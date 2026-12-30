/**
 * `codemesh_investigate` — Source-backed, session-deduplicated behavioral dossier
 * for a symbol or file.
 *
 * Designed specifically for frontier reasoning models (as well as smaller models):
 * combines exact line-numbered source (deduplicated via the MVCC `read_ledger`
 * when `sessionId` is supplied), resolved dependencies with every callsite and
 * enclosing control-flow condition, incoming callers, relevant regression tests,
 * and explicitly unresolved dynamic/callback calls — all within one strict budget.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { CallSite, EdgeConfidence, ResolvedNote, SymbolKind } from "../engine/types.js";
import { isTestPath } from "../indexer/call-binder.js";
import { computeCasKey } from "../indexer/parser.js";
import { queryGraph, resolveGraphTarget, type GraphHop } from "./graph.js";

export type InvestigateIntent = "modify" | "understand" | "debug";

export interface InvestigateInput {
  /** Target symbol (`path:Symbol`, `Symbol`, `symbol:...`) or file path. */
  target: string;
  intent?: InvestigateIntent;
  /** Maximum UTF-8 byte budget for formatted output (default: 4096). */
  budget?: number;
  maxBytes?: number;
  /** Dependency traversal depth (1-2, default: 1). */
  depth?: number;
  asOfTx?: number;
  sessionId?: string;
}

export interface UnresolvedCallInfo {
  line: number;
  expression: string;
  condition?: string;
  reason: "local_callback" | "dynamic_receiver" | "external_or_unindexed";
}

export interface RelevantTestInfo {
  path: string;
  name?: string;
  lineStart?: number;
  lineEnd?: number;
  callLine?: number;
  reason: "calls" | "co_change";
  confidence?: EdgeConfidence | number;
}

export interface InvestigateSource {
  status: "fresh" | "unchanged_in_session" | "modified_since_session" | "unavailable";
  path: string;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  fileHash: string;
  previousTxId?: number;
  lines?: Array<{ line: number; text: string }>;
  truncatedLines?: number;
  note?: string;
}

export interface InvestigateOutput {
  txId: number;
  status: "ok" | "not_found" | "ambiguous";
  target: string;
  intent: InvestigateIntent;
  overloadsSkipped?: number;
  root?: {
    id: string;
    path: string;
    name: string;
    kind: SymbolKind | "file";
    lineStart: number;
    lineEnd: number;
    signature?: string;
    doc?: string;
    notes: ResolvedNote[];
  };
  ambiguousCandidates?: Array<{
    id: string;
    path: string;
    name: string;
    kind: SymbolKind;
    lineStart: number;
    lineEnd: number;
  }>;
  source?: InvestigateSource;
  outgoing: GraphHop[];
  incoming: GraphHop[];
  relevantTests: RelevantTestInfo[];
  unresolvedCalls: UnresolvedCallInfo[];
}

const NOISE_UNRESOLVED = new Set([
  "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "isinstance",
  "issubclass", "hasattr", "getattr", "setattr", "super", "type", "print", "range",
  "enumerate", "zip", "min", "max", "sum", "any", "all", "sorted", "reversed", "repr",
  "id", "hash", "iter", "next", "open", "format", "abs", "round", "append", "extend",
  "insert", "remove", "pop", "push", "shift", "unshift", "map", "filter", "reduce",
  "forEach", "slice", "join", "split", "trim", "strip", "get", "set", "has", "delete",
  "add", "clear", "keys", "values", "items", "update", "copy", "close", "read", "write",
  "log", "warn", "error", "info", "debug", "toString", "stringify", "parse", "clone",
  "unwrap", "expect", "is_empty", "into", "iter", "collect",
  "Error", "TypeError", "ValueError", "KeyError", "RuntimeError", "AttributeError",
  "IndexError", "NotImplementedError", "AssertionError", "OSError", "StopIteration",
  "Exception", "BaseException", "RangeError", "SyntaxError", "ReferenceError",
  "Promise", "Array", "Object", "Map", "Set", "Number", "String", "Boolean", "Date",
  "RegExp", "JSON", "Math", "Buffer",
]);

function extractLineSlice(
  projectRoot: string,
  relPath: string,
  language: string,
  expectedHash: string,
  isPinned: boolean,
  lineStart: number,
  lineEnd: number,
  maxLines: number,
): { lines: Array<{ line: number; text: string }>; truncatedLines: number } | { error: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(projectRoot, relPath));
  } catch {
    return { error: "file unreadable on disk" };
  }
  if (isPinned && computeCasKey(language, bytes) !== expectedHash) {
    return { error: "file content on disk differs from pinned snapshot hash" };
  }
  const allLines = bytes.toString("utf-8").split("\n");
  const startIdx = Math.max(0, lineStart - 1);
  const endIdx = Math.min(allLines.length, lineEnd);
  const totalRequested = Math.max(0, endIdx - startIdx);
  const take = Math.min(totalRequested, maxLines);
  const out: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < take; i++) {
    out.push({ line: startIdx + i + 1, text: allLines[startIdx + i] });
  }
  return { lines: out, truncatedLines: Math.max(0, totalRequested - take) };
}

export function queryInvestigate(
  store: CodeMeshStore,
  sync: SyncEngine,
  projectRoot: string,
  input: InvestigateInput,
): InvestigateOutput {
  const isPinned = input.asOfTx !== undefined;
  const txId = isPinned ? input.asOfTx! : sync.ensureSynced();
  const intent: InvestigateIntent = input.intent ?? "modify";
  const depth = Math.max(1, Math.min(2, input.depth ?? 1));
  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const resolved = resolveGraphTarget(store, input.target, txId, true);
  if (resolved.kind === "not_found") {
    return {
      txId,
      status: "not_found",
      target: input.target,
      intent,
      outgoing: [],
      incoming: [],
      relevantTests: [],
      unresolvedCalls: [],
    };
  }
  if (resolved.kind === "ambiguous") {
    return {
      txId,
      status: "ambiguous",
      target: input.target,
      intent,
      ambiguousCandidates: resolved.candidates.slice(0, 12).map((s) => ({
        id: s.id,
        path: s.path,
        name: s.name,
        kind: s.kind,
        lineStart: s.lineStart,
        lineEnd: s.lineEnd,
      })),
      outgoing: [],
      incoming: [],
      relevantTests: [],
      unresolvedCalls: [],
    };
  }

  const rootId = resolved.kind === "file" ? `file:${resolved.file.path}` : resolved.sym.id;
  const rootPath = resolved.kind === "file" ? resolved.file.path : resolved.sym.path;
  const fileRec = resolved.kind === "file" ? resolved.file : store.getFile(rootPath, txId);
  const lineStart = resolved.kind === "file" ? 1 : resolved.sym.lineStart;
  const lineEnd = resolved.kind === "file" ? Math.min(resolved.file.lineCount, 120) : resolved.sym.lineEnd;
  const notes = store.listResolvedNotes({ targetId: rootId, asOfTx: txId });

  // 1. Source extraction + MVCC session read_ledger deduplication
  let source: InvestigateSource | undefined;
  if (fileRec) {
    const targetBodyHash = resolved.kind === "symbol" ? resolved.sym.bodyHash : fileRec.fileHash;
    const ledger = input.sessionId ? store.getReadLedger(input.sessionId) : [];
    const priorForFile = ledger.filter((r) => r.path === rootPath);
    const exactFreshPrior = priorForFile.find(
      (r) =>
        (r.bodyHash === targetBodyHash || r.bodyHash === fileRec.fileHash) &&
        r.lineStart <= lineStart &&
        r.lineEnd >= lineEnd,
    );
    const olderModifiedPrior = !exactFreshPrior
      ? priorForFile.find((r) => r.lineStart <= lineEnd && r.lineEnd >= lineStart)
      : undefined;

    if (exactFreshPrior) {
      source = {
        status: "unchanged_in_session",
        path: rootPath,
        lineStart,
        lineEnd,
        totalLines: Math.max(0, lineEnd - lineStart + 1),
        fileHash: targetBodyHash.slice(0, 8),
        previousTxId: exactFreshPrior.txId,
        note: `unchanged since delivered at tx:${exactFreshPrior.txId} in session ${input.sessionId}`,
      };
    } else {
      const budget = input.budget ?? input.maxBytes ?? 4096;
      // Estimate generous line cap from budget (~36 bytes/line average; formatter enforces exact UTF-8 budget)
      const maxSourceLines = Math.max(25, Math.min(250, Math.floor((budget * 0.65) / 36)));
      const sliced = extractLineSlice(
        projectRoot,
        rootPath,
        fileRec.language,
        fileRec.fileHash,
        isPinned,
        lineStart,
        lineEnd,
        maxSourceLines,
      );
      if ("error" in sliced) {
        source = {
          status: "unavailable",
          path: rootPath,
          lineStart,
          lineEnd,
          totalLines: Math.max(0, lineEnd - lineStart + 1),
          fileHash: targetBodyHash.slice(0, 8),
          note: sliced.error,
        };
      } else {
        const deliveredEnd = sliced.lines.length > 0 ? sliced.lines[sliced.lines.length - 1].line : lineEnd;
        source = {
          status: olderModifiedPrior ? "modified_since_session" : "fresh",
          path: rootPath,
          lineStart,
          lineEnd,
          totalLines: Math.max(0, lineEnd - lineStart + 1),
          fileHash: targetBodyHash.slice(0, 8),
          ...(olderModifiedPrior ? { previousTxId: olderModifiedPrior.txId } : {}),
          lines: sliced.lines,
          ...(sliced.truncatedLines > 0 ? { truncatedLines: sliced.truncatedLines } : {}),
        };
        if (input.sessionId && !isPinned) {
          store.recordRead({
            sessionId: input.sessionId,
            path: rootPath,
            lineStart,
            lineEnd: deliveredEnd,
            bodyHash: targetBodyHash,
            txId,
          });
        }
      }
    }
  }

  // 2. Production-first dependency graph (no speculative BFS expansion)
  const graphOut = queryGraph(store, sync, {
    target: rootId,
    direction: "both",
    depth,
    includeTests: isTestPath(rootPath),
    expandInferred: false,
    asOfTx: txId,
  });

  // Keep resolved dependencies first; drop speculative inferred noise unless it's depth 1
  const outgoing = graphOut.outgoing.filter((h) => h.confidence === "resolved" || h.depth === 1);
  const incoming = graphOut.incoming.filter((h) => h.confidence === "resolved" || h.depth === 1);

  // 3. Relevant existing regression tests (direct test callers + co-changed test files)
  const relevantTests: RelevantTestInfo[] = [];
  const seenTestKeys = new Set<string>();
  if (!isTestPath(rootPath)) {
    const incomingEdges = store.getEdges({ asOfTx: txId, toId: rootId, types: ["calls", "extends"] });
    const testCallEdges = incomingEdges
      .filter((e) => isTestPath(e.fromPath))
      .sort((a, b) => {
        if (a.confidence !== b.confidence) return a.confidence === "resolved" ? -1 : 1;
        return a.fromPath.localeCompare(b.fromPath) || a.id.localeCompare(b.id);
      });

    for (const e of testCallEdges) {
      if (relevantTests.length >= 6) break;
      const sym = e.fromId.startsWith("symbol:") ? store.getSymbolById(e.fromId, txId) : null;
      const key = `${e.fromPath}:${sym?.name ?? ""}`;
      if (seenTestKeys.has(key)) continue;
      seenTestKeys.add(key);
      const callsites = Array.isArray(e.data?.callsites) ? (e.data.callsites as CallSite[]) : undefined;
      relevantTests.push({
        path: e.fromPath,
        ...(sym ? { name: sym.name, lineStart: sym.lineStart, lineEnd: sym.lineEnd } : {}),
        callLine: callsites?.[0]?.line ?? (typeof e.data?.line === "number" ? e.data.line : undefined),
        reason: "calls",
        confidence: e.confidence,
      });
    }

    for (const co of graphOut.coChanges) {
      if (relevantTests.length >= 8) break;
      if (!isTestPath(co.path)) continue;
      if (relevantTests.some((t) => t.path === co.path)) continue;
      relevantTests.push({
        path: co.path,
        reason: "co_change",
        confidence: co.confidence,
      });
    }
  }

  // 4. Explicitly unresolved calls inside the target (so the agent knows the exact static boundary)
  const unresolvedCalls: UnresolvedCallInfo[] = [];
  if (fileRec) {
    const cas = store.getCasFile(fileRec.fileHash);
    if (cas) {
      const targetSymName = resolved.kind === "symbol" ? resolved.sym.name : null;
      const rawCalls = cas.calls.filter((c) =>
        targetSymName ? c.callerQualifiedName === targetSymName : c.callerQualifiedName === null,
      );
      // Collect every (line, targetLeaf) accounted for by an outgoing edge from rootId
      const resolvedLineCallee = new Set<string>();
      for (const e of store.getEdges({ asOfTx: txId, fromId: rootId, types: ["calls"] })) {
        const targetLeaf = e.toId.split(":").pop()?.split(".").pop()?.replace(/@#\d+$/, "") ?? "";
        if (typeof e.data?.line === "number") resolvedLineCallee.add(`${e.data.line}:${targetLeaf}`);
        if (Array.isArray(e.data?.callsites)) {
          for (const s of e.data.callsites as CallSite[]) {
            if (typeof s.line === "number") resolvedLineCallee.add(`${s.line}:${targetLeaf}`);
          }
        }
      }

      const seenUnres = new Set<string>();
      for (const c of rawCalls) {
        if (resolvedLineCallee.has(`${c.lineNumber}:${c.callee}`)) continue;
        if (!c.calleeIsLocal && NOISE_UNRESOLVED.has(c.callee)) continue;
        const expr = c.receiver ? `${c.receiver}.${c.callee}` : c.callee;
        const key = `${c.lineNumber}:${expr}`;
        if (seenUnres.has(key)) continue;
        seenUnres.add(key);
        const reason: UnresolvedCallInfo["reason"] = c.calleeIsLocal
          ? "local_callback"
          : c.receiver
            ? "dynamic_receiver"
            : "external_or_unindexed";
        unresolvedCalls.push({
          line: c.lineNumber,
          expression: expr,
          ...(c.condition ? { condition: c.condition } : {}),
          reason,
        });
        if (unresolvedCalls.length >= 16) break;
      }
    }
  }

  return {
    txId,
    status: "ok",
    target: input.target,
    intent,
    ...(resolved.kind === "symbol" && resolved.overloadsSkipped ? { overloadsSkipped: resolved.overloadsSkipped } : {}),
    root:
      resolved.kind === "file"
        ? {
            id: rootId,
            path: resolved.file.path,
            name: resolved.file.path,
            kind: "file",
            lineStart,
            lineEnd,
            notes,
          }
        : {
            id: rootId,
            path: resolved.sym.path,
            name: resolved.sym.name,
            kind: resolved.sym.kind,
            lineStart: resolved.sym.lineStart,
            lineEnd: resolved.sym.lineEnd,
            signature: resolved.sym.signature,
            doc: resolved.sym.doc,
            notes,
          },
    source,
    outgoing,
    incoming,
    relevantTests,
    unresolvedCalls,
  };
}
