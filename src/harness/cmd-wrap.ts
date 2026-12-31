/**
 * Transparent command wrapper & PATH shims (v2.6.0).
 *
 * Intercepts verbose test/build commands (pytest, go test, cargo, vitest, jest, tsc)
 * without modifying the coding agent:
 *   - Small passing outputs pass through verbatim.
 *   - Large or failing outputs are archived in SQLite (`obs-XXXX`), compressed
 *     deterministically with zero LLM calls, and linked to failing source spans
 *     via `linkFailureContext` when indexed.
 *   - Exit codes are preserved identically.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeMeshEngine } from "../engine/index.js";
import { linkFailureContext } from "../context/selector.js";

const SHELL_META_RE = /[|&;><`\n]|\$\(/;

const WRAPPABLE_RE =
  /^(?:pytest|py\.test|python3?\s+-m\s+pytest|go\s+test|cargo\s+(?:test|check|build)|npx\s+(?:vitest|vp\s+test|jest|tsc)|npm\s+(?:test|run\s+(?:test|build))|vitest|jest|tsc)(?:\s|$)/;

export interface WrapOptions {
  command: string[];
  sessionId: string;
  maxSummaryBytes?: number;
  minBytes?: number;
  minLines?: number;
  maxBuffer?: number;
}

export interface WrapResult {
  exitCode: number;
  output: string;
  compressed: boolean;
  obsId?: string;
  rawBytes: number;
  summaryBytes: number;
}

export function isWrappableCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.includes("codemesh wrap")) return false;
  if (SHELL_META_RE.test(trimmed)) return false;
  return WRAPPABLE_RE.test(trimmed);
}

/**
 * Recognize simple read-only shell commands (`cat`, `sed -n 'S,Ep'`, `head -n N`)
 * so `PostToolUse(Bash)` can register external reads in the MVCC `read_ledger`.
 */
export function extractShellReadTarget(
  command: string,
): { path: string; lineStart?: number; lineEnd?: number } | null {
  const trimmed = command.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;

  // cat <file>
  const catM = trimmed.match(/^cat\s+(?:--?\s+)?([^\s'"]+|'[^']+'|"[^"]+")$/);
  if (catM) {
    const p = catM[1].replace(/^['"]|['"]$/g, "");
    if (!p.startsWith("-")) return { path: p };
  }

  // sed -n '10,80p' <file>
  const sedM = trimmed.match(
    /^sed\s+-n\s+['"]?(\d+)(?:,(\d+))?p['"]?\s+([^\s'"]+|'[^']+'|"[^"]+")$/,
  );
  if (sedM) {
    const start = Math.max(1, Number(sedM[1]));
    const end = sedM[2] ? Math.max(start, Number(sedM[2])) : start;
    const p = sedM[3].replace(/^['"]|['"]$/g, "");
    if (!p.startsWith("-")) return { path: p, lineStart: start, lineEnd: end };
  }

  // head -n N <file>
  const headM = trimmed.match(/^head\s+(?:-n\s*(\d+)|-(\d+))\s+([^\s'"]+|'[^']+'|"[^"]+")$/);
  if (headM) {
    const count = Math.max(1, Number(headM[1] ?? headM[2]));
    const p = headM[3].replace(/^['"]|['"]$/g, "");
    if (!p.startsWith("-")) return { path: p, lineStart: 1, lineEnd: count };
  }

  return null;
}

export function runWrappedCommand(engine: CodeMeshEngine, opts: WrapOptions): WrapResult {
  if (opts.command.length === 0) {
    throw new Error("wrap requires a command to execute");
  }
  const [bin, ...args] = opts.command;
  const minBytes = opts.minBytes ?? 1200;
  const minLines = opts.minLines ?? 25;
  const res = spawnSync(bin, args, {
    cwd: engine.projectRoot,
    env: { ...process.env, CODEMESH_SHIM_ACTIVE: "1" },
    encoding: "utf-8",
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
  });

  if (res.error) {
    const msg = `error executing ${bin}: ${res.error.message}\n`;
    return {
      exitCode: 127,
      output: msg,
      compressed: false,
      rawBytes: Buffer.byteLength(msg, "utf-8"),
      summaryBytes: Buffer.byteLength(msg, "utf-8"),
    };
  }

  const exitCode = res.status ?? 1;
  const raw = (res.stdout ?? "") + (res.stderr ? (res.stdout ? "\n" : "") + res.stderr : "");
  const rawBytes = Buffer.byteLength(raw, "utf-8");
  const lineCount = raw ? raw.split(/\r?\n/).length : 0;

  if (exitCode === 0 && rawBytes < minBytes && lineCount < minLines) {
    return {
      exitCode,
      output: raw,
      compressed: false,
      rawBytes,
      summaryBytes: rawBytes,
    };
  }

  const obs = engine.recordObservation(opts.sessionId, {
    command: opts.command.join(" "),
    exitCode,
    rawText: raw,
    maxSummaryBytes: opts.maxSummaryBytes,
  });

  let out = obs.summaryText;
  if (
    (obs.summaryJson.status === "failed" || obs.summaryJson.status === "error") &&
    obs.summaryJson.failureGroups.length > 0
  ) {
    try {
      const linked = linkFailureContext(
        engine.store,
        engine.syncEngine,
        engine.projectRoot,
        obs.summaryJson.failureGroups,
        1200,
      );
      if (linked) out += "\n\n" + linked;
    } catch {
      // Never fail wrapped command execution because source linking encountered an error
    }
  }

  const summaryBytes = Buffer.byteLength(out, "utf-8");
  return {
    exitCode,
    output: out,
    compressed: true,
    obsId: obs.obsId,
    rawBytes,
    summaryBytes,
  };
}

function buildShimScript(tool: string, cliJsPath: string): string {
  const escapedCli = cliJsPath.replace(/'/g, "'\\''");
  const condition =
    tool === "go"
      ? `[ "\${1:-}" = "test" ]`
      : tool === "cargo"
        ? `case "\${1:-}" in test|check|build) true ;; *) false ;; esac`
        : tool === "npx"
          ? `case "\${1:-}" in vitest|jest|tsc) true ;; vp) [ "\${2:-}" = "test" ] ;; *) false ;; esac`
          : `true`;

  return `#!/usr/bin/env bash
# Generated by codemesh shim install — transparently archives bulky ${tool} output.
SHIM_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
REAL_BIN=""
IFS=: read -ra _CM_DIRS <<< "$PATH"
for _d in "\${_CM_DIRS[@]}"; do
  [ -z "$_d" ] && continue
  [ "$_d" = "$SHIM_DIR" ] && continue
  if [ -x "$_d/${tool}" ] && [ ! -d "$_d/${tool}" ]; then
    REAL_BIN="$_d/${tool}"
    break
  fi
done
if [ -z "$REAL_BIN" ]; then
  echo "codemesh shim: could not locate real '${tool}' on PATH" >&2
  exit 127
fi
if [ "\${CODEMESH_SHIM_ACTIVE:-}" = "1" ] || [ ! -f ".codemesh/codemesh.db" ]; then
  exec "$REAL_BIN" "$@"
fi
if ${condition}; then
  exec node '${escapedCli}' wrap --session "\${CODEMESH_SESSION:-shim-default}" -- "$REAL_BIN" "$@"
fi
exec "$REAL_BIN" "$@"
`;
}

export function installShims(binDir: string, cliJsPath: string): string[] {
  mkdirSync(binDir, { recursive: true });
  const tools = ["pytest", "go", "cargo", "vitest", "jest", "npx"];
  const installed: string[] = [];
  for (const tool of tools) {
    const target = join(binDir, tool);
    writeFileSync(target, buildShimScript(tool, cliJsPath), "utf-8");
    chmodSync(target, 0o755);
    installed.push(target);
  }
  return installed;
}
