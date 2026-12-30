/**
 * `codemesh_outline` — Lossless AST skeletons served directly from Layer A (CAS).
 *
 * Replaces blind whole-file reads (e.g., 948-line `FieldInfo` dumps) with an
 * instant ~2 KB structural map exposing every class, method, signature, 1-line
 * docstring, direct call hint, and exact `Lstart-Lend` range for native `Read`.
 */

import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ResolvedNote } from "../engine/types.js";

export interface OutlineInput {
  /** 1-8 file paths, `file:<path>`, `symbol:<path>:<name>`, or `<path>:<ClassName>`. */
  targets: string[];
  asOfTx?: number;
  sinceTx?: number;
  sessionId?: string;
  maxBytes?: number;
}

export interface OutlineEntry {
  target: string;
  status: "ok" | "unchanged" | "not_found";
  path?: string;
  missingSymbol?: string;
  availableSymbols?: string[];
  fileHash?: string;
  lineCount?: number;
  language?: string;
  deltaStatus?: "unchanged" | "modified" | "added";
  outline?: string;
  importsCount?: number;
  importedByCount?: number;
  notes?: ResolvedNote[];
}

export interface OutlineOutput {
  txId: number;
  entries: OutlineEntry[];
}

function parseTarget(raw: string): { path: string; symbolFilter?: string } {
  const t = raw.trim();
  if (t.startsWith("file:")) return { path: t.slice(5) };
  if (t.startsWith("symbol:")) {
    const rest = t.slice(7);
    const idx = rest.indexOf(":");
    if (idx > 0) return { path: rest.slice(0, idx), symbolFilter: rest.slice(idx + 1).replace(/@(?:L|#)\d+$/, "") };
  }
  const colon = t.indexOf(":");
  if (colon > 0 && !t.startsWith("/")) {
    return { path: t.slice(0, colon), symbolFilter: t.slice(colon + 1) };
  }
  return { path: t.replace(/^(\.\/)+/, "") };
}

export function queryOutline(store: CodeMeshStore, sync: SyncEngine, input: OutlineInput): OutlineOutput {
  const targets = input.targets.slice(0, 8);
  const parsed = targets.map(parseTarget);

  const txId =
    input.asOfTx !== undefined
      ? input.asOfTx
      : sync.ensureFreshForPaths(parsed.map((p) => p.path));

  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const entries: OutlineEntry[] = [];

  for (let i = 0; i < targets.length; i++) {
    const raw = targets[i];
    const { path, symbolFilter } = parsed[i];
    const file = store.getFile(path, txId);
    if (!file) {
      entries.push({ target: raw, status: "not_found", path });
      continue;
    }

    // MVCC short-circuit when caller passes `sinceTx` and file_hash is unchanged!
    let deltaStatus: "unchanged" | "modified" | "added" | undefined;
    if (input.sinceTx !== undefined && input.sinceTx > 0) {
      const oldFile = store.getFile(path, input.sinceTx);
      if (!oldFile) deltaStatus = "added";
      else if (oldFile.fileHash === file.fileHash) {
        entries.push({
          target: raw,
          status: "unchanged",
          path: file.path,
          fileHash: file.fileHash.slice(0, 8),
          lineCount: file.lineCount,
          language: file.language,
          deltaStatus: "unchanged",
        });
        continue;
      } else {
        deltaStatus = "modified";
      }
    }

    const cas = store.getCasFile(file.fileHash);
    const importsCount = store.getEdges({ asOfTx: txId, fromPath: file.path, types: ["imports"] }).length;
    const importedByCount = store.getEdges({ asOfTx: txId, toPath: file.path, types: ["imports"] }).length;
    const notes = store.listResolvedNotes({ pathPrefix: file.path, asOfTx: txId });

    let outline = cas?.outlineText ?? "";
    if (symbolFilter) {
      // Scope outline to the requested class/symbol and its nested members
      const syms = store.getSymbols({ asOfTx: txId, path: file.path });
      let matching = syms.filter((s) => s.name === symbolFilter || s.name.startsWith(`${symbolFilter}.`));
      if (matching.length === 0) {
        matching = syms.filter((s) => s.leafName === symbolFilter);
      }
      if (matching.length === 0) {
        const topLevel = syms.filter((s) => !s.name.includes(".")).map((s) => s.name).slice(0, 12);
        entries.push({
          target: raw,
          status: "not_found",
          path: file.path,
          missingSymbol: symbolFilter,
          ...(topLevel.length > 0 ? { availableSymbols: topLevel } : {}),
        });
        continue;
      }
      const lines: string[] = [];
      for (const s of matching) {
        const baseDepth = s.name.startsWith(`${symbolFilter}.`) ? symbolFilter.split(".").length : s.name.split(".").length;
        const depth = s.name === symbolFilter ? 0 : Math.max(0, s.name.split(".").length - baseDepth);
        const indent = "  ".repeat(depth);
        const docTag = s.doc ? `  # ${s.doc}` : "";
        lines.push(`${indent}L${s.lineStart}-${s.lineEnd}  ${s.kind} ${s.signature}${docTag}`);
      }
      outline = lines.join("\n");
    }

    entries.push({
      target: raw,
      status: "ok",
      path: file.path,
      fileHash: file.fileHash.slice(0, 8),
      lineCount: file.lineCount,
      language: file.language,
      deltaStatus,
      outline,
      importsCount,
      importedByCount,
      notes,
    });
  }

  return { txId, entries };
}
