/**
 * `codemesh read` & `codemesh session record-read` — Cross-tool, session-deduplicated
 * source reading backed by the shared MVCC `read_ledger`.
 *
 * Bridges shell-based coding agents (e.g. Codex CLI using `cat`/`sed`) into the same
 * read ledger used by `codemesh investigate` and the Claude/Antigravity Read hook:
 * - Reading `runner.py` or `main.py:250-400` via `codemesh read --session s1` records
 *   exact delivered ranges in `read_ledger` so subsequent `codemesh read` or
 *   `codemesh investigate --session s1` calls skip already-delivered lines cleanly.
 * - `codemesh session record-read` registers ranges read via external `cat`/`sed`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import { computeCasKey } from "../indexer/parser.js";
import { resolveGraphTarget } from "./graph.js";
import { mergeIntervals, subtractIntervals } from "./investigate.js";

export interface ReadInput {
  /** 1-8 targets: `path`, `path:Lstart-Lend`, `path:start-end`, or `path:Symbol`. */
  targets: string[];
  sessionId?: string;
  asOfTx?: number;
  maxBytes?: number;
}

export interface ReadEntry {
  target: string;
  status: "fresh" | "partial_in_session" | "unchanged_in_session" | "modified_since_session" | "not_found" | "unavailable";
  path?: string;
  symbolName?: string;
  lineStart?: number;
  lineEnd?: number;
  totalLines?: number;
  fileHash?: string;
  previousTxId?: number;
  alreadyDeliveredRanges?: Array<[number, number]>;
  deliveredRanges?: Array<[number, number]>;
  remainingRanges?: Array<[number, number]>;
  lines?: Array<{ line: number; text: string }>;
  truncatedLines?: number;
  note?: string;
}

export interface ReadOutput {
  txId: number;
  sessionId?: string;
  entries: ReadEntry[];
}

export interface RecordReadInput {
  targets: string[];
  sessionId: string;
}

export interface RecordReadOutput {
  txId: number;
  sessionId: string;
  recorded: Array<{ target: string; path: string; lineStart: number; lineEnd: number; status: "recorded" | "not_found" }>;
}

interface ParsedReadSpec {
  raw: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
  symbolFilter?: string;
}

export function parseReadSpec(raw: string): ParsedReadSpec {
  const t = raw.trim().replace(/^(\.\/)+/, "");
  // Match `path:L12-L40`, `path:L12-40`, `path:12-40`, or single line `path:L12` / `path:12`
  const rangeMatch = t.match(/^(.+?):L?(\d+)(?:-L?(\d+))?$/);
  if (rangeMatch) {
    const start = Math.max(1, Number(rangeMatch[2]));
    const end = rangeMatch[3] ? Math.max(start, Number(rangeMatch[3])) : start;
    return { raw, path: rangeMatch[1], lineStart: start, lineEnd: end };
  }
  const colon = t.indexOf(":");
  if (colon > 0 && !t.startsWith("/")) {
    return { raw, path: t.slice(0, colon), symbolFilter: t.slice(colon + 1) };
  }
  return { raw, path: t };
}

function groupContiguous(lines: Array<{ line: number; text: string }>): Array<[number, number]> {
  if (lines.length === 0) return [];
  const ranges: Array<[number, number]> = [];
  let s = lines[0].line;
  let prev = lines[0].line;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].line === prev + 1) {
      prev = lines[i].line;
    } else {
      ranges.push([s, prev]);
      s = lines[i].line;
      prev = lines[i].line;
    }
  }
  ranges.push([s, prev]);
  return ranges;
}

export function queryRead(
  store: CodeMeshStore,
  sync: SyncEngine,
  projectRoot: string,
  input: ReadInput,
): ReadOutput {
  const targets = input.targets.slice(0, 8);
  const specs = targets.map(parseReadSpec);
  const isPinned = input.asOfTx !== undefined;
  const txId = isPinned ? input.asOfTx! : sync.ensureFreshForPaths(specs.map((s) => s.path));
  const totalBudget = Math.max(512, Math.min(131072, input.maxBytes ?? 16384));

  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const entries: ReadEntry[] = [];
  let remainingBudget = totalBudget - 96;

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const leftCount = specs.length - i;
    const sliceBudget = Math.max(256, Math.floor(remainingBudget / leftCount));

    let path = spec.path;
    let lineStart = spec.lineStart ?? 1;
    let lineEnd = spec.lineEnd;
    let symbolName: string | undefined;
    let symBodyHash: string | undefined;

    if (spec.symbolFilter) {
      const resolved = resolveGraphTarget(store, `${spec.path}:${spec.symbolFilter}`, txId, true);
      if (resolved.kind !== "symbol") {
        entries.push({ target: spec.raw, status: "not_found", path: spec.path, note: `symbol "${spec.symbolFilter}" not found` });
        continue;
      }
      path = resolved.sym.path;
      lineStart = resolved.sym.lineStart;
      lineEnd = resolved.sym.lineEnd;
      symbolName = resolved.sym.name;
      symBodyHash = resolved.sym.bodyHash;
    }

    const fileRec = store.getFile(path, txId);
    if (!fileRec) {
      entries.push({ target: spec.raw, status: "not_found", path });
      continue;
    }

    const clampedStart = Math.max(1, Math.min(fileRec.lineCount, lineStart));
    const clampedEnd = Math.max(clampedStart, Math.min(fileRec.lineCount, lineEnd ?? fileRec.lineCount));
    const totalLines = clampedEnd - clampedStart + 1;
    const matchHashes = new Set<string>([fileRec.fileHash]);
    if (symBodyHash) matchHashes.add(symBodyHash);

    const ledger = input.sessionId ? store.getReadLedger(input.sessionId) : [];
    const priorForFile = ledger.filter((r) => r.path === path);
    const freshPrior = priorForFile.filter((r) => matchHashes.has(r.bodyHash));
    const alreadyDelivered = mergeIntervals(
      freshPrior
        .map((r): [number, number] => [Math.max(clampedStart, r.lineStart), Math.min(clampedEnd, r.lineEnd)])
        .filter(([s, e]) => s <= e),
    );
    const missingRanges = subtractIntervals([clampedStart, clampedEnd], alreadyDelivered);
    const latestFreshTx = freshPrior.length > 0 ? Math.max(...freshPrior.map((r) => r.txId)) : undefined;
    const olderModified =
      freshPrior.length === 0
        ? priorForFile.find((r) => r.lineStart <= clampedEnd && r.lineEnd >= clampedStart)
        : undefined;

    if (missingRanges.length === 0) {
      entries.push({
        target: spec.raw,
        status: "unchanged_in_session",
        path,
        ...(symbolName ? { symbolName } : {}),
        lineStart: clampedStart,
        lineEnd: clampedEnd,
        totalLines,
        fileHash: fileRec.fileHash.slice(0, 8),
        previousTxId: latestFreshTx,
        alreadyDeliveredRanges: alreadyDelivered,
      });
      remainingBudget = Math.max(0, remainingBudget - 120);
      continue;
    }

    let diskLines: string[];
    try {
      const bytes = readFileSync(join(projectRoot, path));
      if (isPinned && computeCasKey(fileRec.language, bytes) !== fileRec.fileHash) {
        entries.push({
          target: spec.raw,
          status: "unavailable",
          path,
          lineStart: clampedStart,
          lineEnd: clampedEnd,
          note: "file content on disk differs from pinned snapshot hash",
        });
        continue;
      }
      diskLines = bytes.toString("utf-8").split("\n");
    } catch {
      entries.push({ target: spec.raw, status: "unavailable", path, note: "file unreadable on disk" });
      continue;
    }

    const lineByteBudget = Math.max(120, sliceBudget - 160);
    const deliveredLines: Array<{ line: number; text: string }> = [];
    let bytesUsed = 0;
    let hitCap = false;

    for (const [ms, me] of missingRanges) {
      const end = Math.min(diskLines.length, me);
      for (let ln = Math.max(1, ms); ln <= end; ln++) {
        const text = diskLines[ln - 1];
        const sz = Buffer.byteLength(`L${ln}: ${text}`, "utf-8") + 1;
        if (deliveredLines.length > 0 && bytesUsed + sz > lineByteBudget) {
          hitCap = true;
          break;
        }
        deliveredLines.push({ line: ln, text });
        bytesUsed += sz;
      }
      if (hitCap) break;
    }

    const deliveredRanges = groupContiguous(deliveredLines);
    const allNowDelivered = mergeIntervals([...alreadyDelivered, ...deliveredRanges]);
    const remainingRanges = subtractIntervals([clampedStart, clampedEnd], allNowDelivered);
    const truncatedLines = remainingRanges.reduce((sum, [s, e]) => sum + (e - s + 1), 0);

    const status: ReadEntry["status"] =
      alreadyDelivered.length > 0
        ? "partial_in_session"
        : olderModified
          ? "modified_since_session"
          : "fresh";

    entries.push({
      target: spec.raw,
      status,
      path,
      ...(symbolName ? { symbolName } : {}),
      lineStart: clampedStart,
      lineEnd: clampedEnd,
      totalLines,
      fileHash: fileRec.fileHash.slice(0, 8),
      ...(latestFreshTx !== undefined
        ? { previousTxId: latestFreshTx }
        : olderModified
          ? { previousTxId: olderModified.txId }
          : {}),
      ...(alreadyDelivered.length > 0 ? { alreadyDeliveredRanges: alreadyDelivered } : {}),
      ...(deliveredRanges.length > 0 ? { deliveredRanges } : {}),
      ...(remainingRanges.length > 0 ? { remainingRanges } : {}),
      lines: deliveredLines,
      ...(truncatedLines > 0 ? { truncatedLines } : {}),
    });

    if (input.sessionId && !isPinned && deliveredRanges.length > 0) {
      // Record under `fileRec.fileHash` so ANY symbol inside this file immediately recognizes
      // these lines as already delivered when `codemesh investigate --session <id>` runs!
      for (const [ds, de] of deliveredRanges) {
        store.recordRead({
          sessionId: input.sessionId,
          path,
          lineStart: ds,
          lineEnd: de,
          bodyHash: fileRec.fileHash,
          txId,
        });
      }
    }

    remainingBudget = Math.max(0, remainingBudget - bytesUsed - 140);
  }

  return {
    txId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    entries,
  };
}

export function recordExternalRead(
  store: CodeMeshStore,
  sync: SyncEngine,
  input: RecordReadInput,
): RecordReadOutput {
  const specs = input.targets.slice(0, 16).map(parseReadSpec);
  const txId = sync.ensureFreshForPaths(specs.map((s) => s.path));
  store.touchSession(input.sessionId, txId);

  const recorded: RecordReadOutput["recorded"] = [];
  for (const spec of specs) {
    let path = spec.path;
    let lineStart = spec.lineStart ?? 1;
    let lineEnd = spec.lineEnd;
    if (spec.symbolFilter) {
      const res = resolveGraphTarget(store, `${spec.path}:${spec.symbolFilter}`, txId, true);
      if (res.kind !== "symbol") {
        recorded.push({ target: spec.raw, path: spec.path, lineStart: 0, lineEnd: 0, status: "not_found" });
        continue;
      }
      path = res.sym.path;
      lineStart = res.sym.lineStart;
      lineEnd = res.sym.lineEnd;
    }
    const fileRec = store.getFile(path, txId);
    if (!fileRec) {
      recorded.push({ target: spec.raw, path, lineStart: 0, lineEnd: 0, status: "not_found" });
      continue;
    }
    const s = Math.max(1, Math.min(fileRec.lineCount, lineStart));
    const e = Math.max(s, Math.min(fileRec.lineCount, lineEnd ?? fileRec.lineCount));
    store.recordRead({
      sessionId: input.sessionId,
      path,
      lineStart: s,
      lineEnd: e,
      bodyHash: fileRec.fileHash,
      txId,
    });
    recorded.push({ target: spec.raw, path, lineStart: s, lineEnd: e, status: "recorded" });
  }

  return { txId, sessionId: input.sessionId, recorded };
}
