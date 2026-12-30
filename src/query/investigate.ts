/**
 * `codemesh_investigate` — Source-backed, session-deduplicated behavioral dossier
 * for a symbol or file.
 *
 * Designed specifically for frontier reasoning models (as well as smaller models):
 * - Computes exact unread line intervals against the MVCC `read_ledger` and fits
 *   source lines strictly within the post-metadata byte budget BEFORE recording
 *   delivery, so clipped lines are never falsely marked as delivered.
 * - Adapts evidence selection, ranking, and section budgets to `--intent`
 *   (`modify` | `understand` | `debug`).
 * - Surfaces resolved dependencies with all callsites & enclosing conditions,
 *   incoming callers, exception/cleanup paths (`debug`), multi-signal relevant
 *   regression tests, and explicitly unresolved dynamic/callback calls.
 */

import { createHash } from "node:crypto";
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
  /** Single target symbol (`path:Symbol`, `Symbol`, `symbol:...`) or file path. */
  target?: string;
  /** Optional batch of 1-6 targets sharing the same budget and session ledger. */
  targets?: string[];
  intent?: InvestigateIntent;
  /** Maximum UTF-8 byte budget for formatted output (default: 4096). */
  budget?: number;
  maxBytes?: number;
  /** Dependency traversal depth (1-2; defaults to 2 for `understand`, 1 otherwise). */
  depth?: number;
  /** Include source body (default: true). Set false (`--no-source`) when file was already read via shell. */
  includeSource?: boolean;
  /** Expand full source of large classes (>60L) instead of emitting a compact member skeleton (default: false). */
  expandClass?: boolean;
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
  reason: "calls" | "indirect_call" | "fts_match" | "co_change";
  confidence?: EdgeConfidence | number;
}

export interface DebugPathEntry {
  line: number;
  kind: "error" | "handler" | "cleanup";
  text: string;
}

export interface InvestigateSource {
  status:
    | "fresh"
    | "partial_in_session"
    | "unchanged_in_session"
    | "modified_since_session"
    | "class_skeleton"
    | "omitted"
    | "unavailable";
  path: string;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  fileHash: string;
  previousTxId?: number;
  /** Ranges already delivered earlier in this session (when partial or unchanged). */
  alreadyDeliveredRanges?: Array<[number, number]>;
  /** Exact contiguous line ranges delivered in THIS response and recorded in read_ledger. */
  deliveredRanges?: Array<[number, number]>;
  /** Unread line ranges still remaining due to budget (retrievable on follow-up call). */
  remainingRanges?: Array<[number, number]>;
  lines?: Array<{ line: number; text: string }>;
  /** Compact member skeleton lines when a large class (>60L) is summarized by default. */
  skeletonLines?: string[];
  truncatedLines?: number;
  note?: string;
}

export interface InvestigateOutput {
  txId: number;
  status: "ok" | "not_found" | "ambiguous";
  target: string;
  intent: InvestigateIntent;
  /** Effective UTF-8 byte budget used to fit source and metadata sections. */
  budget: number;
  overloadsSkipped?: number;
  /** Incremental metadata deduplication state for repeat calls in the same session. */
  metadataStatus?: "fresh" | "unchanged_in_session" | "modified_since_session";
  metadataPreviousTxId?: number;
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
  debugPaths?: DebugPathEntry[];
  outgoing: GraphHop[];
  incoming: GraphHop[];
  relevantTests: RelevantTestInfo[];
  unresolvedCalls: UnresolvedCallInfo[];
  /** Present when multiple targets were investigated in one batched call. */
  batch?: InvestigateOutput[];
}

export interface IntentBudgetProfile {
  defaultDepth: number;
  maxTests: number;
  outgoingShare: number;
  incomingShare: number;
  testsShare: number;
  unresolvedShare: number;
  debugPathsShare: number;
}

export function getIntentProfile(intent: InvestigateIntent): IntentBudgetProfile {
  if (intent === "understand") {
    return {
      defaultDepth: 2,
      maxTests: 3,
      outgoingShare: 0.34,
      incomingShare: 0.12,
      testsShare: 0.06,
      unresolvedShare: 0.08,
      debugPathsShare: 0,
    };
  }
  if (intent === "debug") {
    return {
      defaultDepth: 1,
      maxTests: 8,
      outgoingShare: 0.2,
      incomingShare: 0.12,
      testsShare: 0.22,
      unresolvedShare: 0.1,
      debugPathsShare: 0.14,
    };
  }
  // modify (default)
  return {
    defaultDepth: 1,
    maxTests: 8,
    outgoingShare: 0.22,
    incomingShare: 0.2,
    testsShare: 0.18,
    unresolvedShare: 0.08,
    debugPathsShare: 0,
  };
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

const DEBUG_TEST_SIGNAL = /(fail|error|exception|group|multiple|teardown|cleanup|retry|interrupt|crash|panic|edge|recover|finaliz)/i;

/** Subtract a set of delivered `[start, end]` inclusive intervals from `[rangeStart, rangeEnd]`. */
export function subtractIntervals(
  range: [number, number],
  delivered: Array<[number, number]>,
): Array<[number, number]> {
  let remaining: Array<[number, number]> = range[0] <= range[1] ? [range] : [];
  for (const [ds, de] of delivered) {
    const next: Array<[number, number]> = [];
    for (const [rs, re] of remaining) {
      if (de < rs || ds > re) {
        next.push([rs, re]);
      } else {
        if (ds > rs) next.push([rs, ds - 1]);
        if (de < re) next.push([de + 1, re]);
      }
    }
    remaining = next;
    if (remaining.length === 0) break;
  }
  return remaining;
}

/** Merge overlapping/adjacent inclusive line intervals without mutating input tuples. */
export function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length === 0) return [];
  const sorted = intervals
    .map(([s, e]): [number, number] => [s, e])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1];
    const cur = sorted[i];
    if (cur[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], cur[1]);
    } else {
      out.push([cur[0], cur[1]]);
    }
  }
  return out;
}

function groupContiguousLines(lines: Array<{ line: number; text: string }>): Array<[number, number]> {
  if (lines.length === 0) return [];
  const ranges: Array<[number, number]> = [];
  let start = lines[0].line;
  let prev = lines[0].line;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].line === prev + 1) {
      prev = lines[i].line;
    } else {
      ranges.push([start, prev]);
      start = lines[i].line;
      prev = lines[i].line;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

function extractDebugPaths(allLines: string[], lineStart: number, lineEnd: number): DebugPathEntry[] {
  const entries: DebugPathEntry[] = [];
  const startIdx = Math.max(0, lineStart - 1);
  const endIdx = Math.min(allLines.length, lineEnd);
  for (let i = startIdx; i < endIdx; i++) {
    const trimmed = allLines[i].trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    let kind: DebugPathEntry["kind"] | null = null;
    if (/^(finally\b|defer\b)|\b(teardown|cleanup|finaliz\w*)\s*\(/.test(trimmed)) {
      kind = "cleanup";
    } else if (/^(except\b|catch\b|try\s*[:{])/.test(trimmed)) {
      kind = "handler";
    } else if (/^(raise\b|throw\b|panic\s*\()|\b(BaseExceptionGroup|ExceptionGroup|Err\()/.test(trimmed)) {
      kind = "error";
    }
    if (kind) {
      entries.push({ line: i + 1, kind, text: trimmed.slice(0, 100) });
      if (entries.length >= 10) break;
    }
  }
  return entries;
}

function hasDebugCondition(hop: GraphHop): boolean {
  return (hop.callsites ?? []).some(
    (s) => Boolean(s.condition && /(except|catch|finally|if\b|else|elif)/i.test(s.condition)),
  );
}

function tokenizeIdent(raw: string): string[] {
  return [
    ...new Set(
      raw
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3 && !["def", "get", "set", "run", "test", "src", "self"].includes(t)),
    ),
  ];
}

/**
 * Estimate exact UTF-8 byte cost of formatted non-source sections (header + clipped metadata)
 * matching `formatInvestigate` so `queryInvestigate` delivers ONLY source lines that 100%
 * survive final formatting without subsequent clipping.
 */
function computeMetadataHash(payload: {
  outgoing: GraphHop[];
  incoming: GraphHop[];
  relevantTests: RelevantTestInfo[];
  unresolvedCalls: UnresolvedCallInfo[];
  debugPaths?: DebugPathEntry[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        o: payload.outgoing.map((h) => [h.depth, h.fromId, h.nodeId, h.edgeType, h.confidence, h.callsites ?? h.callLine]),
        i: payload.incoming.map((h) => [h.depth, h.fromId, h.nodeId, h.edgeType, h.confidence, h.callsites ?? h.callLine]),
        t: payload.relevantTests.map((t) => [t.path, t.name ?? "", t.reason, t.callLine ?? 0]),
        u: payload.unresolvedCalls.map((u) => [u.line, u.expression, u.reason, u.condition ?? ""]),
        d: (payload.debugPaths ?? []).map((d) => [d.line, d.kind, d.text]),
      }),
    )
    .digest("hex");
}

function estimateMetadataBytes(
  out: {
    txId: number;
    intent: InvestigateIntent;
    overloadsSkipped?: number;
    metadataUnchanged?: boolean;
    root: NonNullable<InvestigateOutput["root"]>;
    debugPaths?: DebugPathEntry[];
    outgoing: GraphHop[];
    incoming: GraphHop[];
    relevantTests: RelevantTestInfo[];
    unresolvedCalls: UnresolvedCallInfo[];
  },
  maxBudget: number,
): number {
  const profile = getIntentProfile(out.intent);
  const headerLines = [
    `[tx:${out.txId}] investigate ${out.root.kind} ${out.root.name} (${out.root.path}:L${out.root.lineStart}-${out.root.lineEnd}) [intent:${out.intent}${out.overloadsSkipped ? `; ${out.overloadsSkipped} overload stubs skipped` : ""}]`,
  ];
  if (out.root.signature) headerLines.push(`  sig: ${out.root.signature}`);
  if (out.root.doc) headerLines.push(`  doc: ${out.root.doc}`);
  for (const n of out.root.notes) headerLines.push(`  [note:${n.noteId} ${n.status}] ${n.content}`);

  const headerBytes = Buffer.byteLength(headerLines.join("\n"), "utf-8");
  if (out.metadataUnchanged) {
    return headerBytes + 112;
  }

  const availAfterHeader = Math.max(256, maxBudget - headerBytes - 48);

  const estimateSection = (lineCount: number, approxBytesPerLine: number, maxShare: number): number => {
    if (lineCount === 0 || maxShare <= 0) return 0;
    const cap = Math.max(160, Math.floor(availAfterHeader * maxShare));
    const est = 48 + lineCount * approxBytesPerLine;
    return Math.min(cap, est) + 4;
  };

  // Use exact line estimates slightly conservatively so formatInvestigate never clips source
  const metaReserved =
    estimateSection(out.debugPaths?.length ?? 0, 72, profile.debugPathsShare) +
    estimateSection(out.outgoing.length, 110, profile.outgoingShare) +
    estimateSection(out.incoming.length, 110, profile.incomingShare) +
    estimateSection(out.relevantTests.length, 82, profile.testsShare) +
    estimateSection(out.unresolvedCalls.length, 72, profile.unresolvedShare);

  return headerBytes + metaReserved + 64;
}

const LARGE_CLASS_LINE_THRESHOLD = 60;

function runSingleInvestigate(
  store: CodeMeshStore,
  sync: SyncEngine,
  projectRoot: string,
  target: string,
  txId: number,
  isPinned: boolean,
  maxBudget: number,
  input: InvestigateInput,
): InvestigateOutput {
  const intent: InvestigateIntent = input.intent ?? "modify";
  const profile = getIntentProfile(intent);
  const depth = Math.max(1, Math.min(2, input.depth ?? profile.defaultDepth));
  const includeSource = input.includeSource ?? true;
  const expandClass = input.expandClass ?? false;

  const resolved = resolveGraphTarget(store, target, txId, true);
  if (resolved.kind === "not_found") {
    return {
      txId,
      status: "not_found",
      target,
      intent,
      budget: maxBudget,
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
      target,
      intent,
      budget: maxBudget,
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
  const rootObj: NonNullable<InvestigateOutput["root"]> =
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
        };

  // 1. Production-first dependency graph (no speculative BFS expansion)
  const graphOut = queryGraph(store, sync, {
    target: rootId,
    direction: "both",
    depth,
    includeTests: isTestPath(rootPath),
    expandInferred: false,
    asOfTx: txId,
  });

  let outgoing = graphOut.outgoing.filter((h) => h.confidence === "resolved" || h.depth === 1);
  let incoming = graphOut.incoming.filter((h) => h.confidence === "resolved" || h.depth === 1);

  if (intent === "debug") {
    // Prioritize conditional / exception / cleanup hops first for debugging
    const debugSort = (a: GraphHop, b: GraphHop): number => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      const aDbg = hasDebugCondition(a) ? 0 : 1;
      const bDbg = hasDebugCondition(b) ? 0 : 1;
      if (aDbg !== bDbg) return aDbg - bDbg;
      return (a.callLine ?? 0) - (b.callLine ?? 0);
    };
    outgoing = [...outgoing].sort(debugSort);
    incoming = [...incoming].sort(debugSort);
  }

  // 2. Multi-signal relevant regression test discovery (direct callers + 2-hop callers + FTS test symbols + co-changes)
  const relevantTests: RelevantTestInfo[] = [];
  if (!isTestPath(rootPath)) {
    const targetTokens = tokenizeIdent(`${rootObj.name} ${rootPath.split("/").pop()?.replace(/\.[^.]+$/, "") ?? ""}`);
    type ScoredTest = RelevantTestInfo & { tier: number; score: number };
    const candidates: ScoredTest[] = [];
    const seenKeys = new Set<string>();

    const addCandidate = (t: RelevantTestInfo, tier: number): void => {
      const key = `${t.path}:${t.name ?? ""}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      const pathLower = t.path.toLowerCase();
      const nameLower = (t.name ?? "").toLowerCase();
      let score = 0;
      for (const tok of targetTokens) {
        if (nameLower.includes(tok)) score += 4;
        else if (pathLower.includes(tok)) score += 2;
      }
      const nameDebugHits = (nameLower.match(new RegExp(DEBUG_TEST_SIGNAL.source, "gi")) ?? []).length;
      if (nameDebugHits > 0) {
        score += (intent === "debug" ? 6 : 2) * Math.min(3, nameDebugHits);
      } else if (DEBUG_TEST_SIGNAL.test(pathLower)) {
        score += intent === "debug" ? 2 : 1;
      }
      if (t.confidence === "resolved") score += 2;
      candidates.push({ ...t, tier, score });
    };

    // Tier 0: Direct test callers of rootId
    const directIncoming = store.getEdges({ asOfTx: txId, toId: rootId, types: ["calls", "extends"] });
    for (const e of directIncoming) {
      if (!isTestPath(e.fromPath)) continue;
      const sym = e.fromId.startsWith("symbol:") ? store.getSymbolById(e.fromId, txId) : null;
      const callsites = Array.isArray(e.data?.callsites) ? (e.data.callsites as CallSite[]) : undefined;
      addCandidate(
        {
          path: e.fromPath,
          ...(sym ? { name: sym.name, lineStart: sym.lineStart, lineEnd: sym.lineEnd } : {}),
          callLine: callsites?.[0]?.line ?? (typeof e.data?.line === "number" ? e.data.line : undefined),
          reason: "calls",
          confidence: e.confidence,
        },
        0,
      );
    }

    // Tier 1: 2-hop test callers via direct production callers of rootId
    const prodCallers = incoming.filter((h) => h.depth === 1 && !isTestPath(h.path)).slice(0, 6);
    for (const caller of prodCallers) {
      const callerTests = store.getEdges({ asOfTx: txId, toId: caller.nodeId, types: ["calls"] });
      for (const e of callerTests) {
        if (!isTestPath(e.fromPath)) continue;
        const sym = e.fromId.startsWith("symbol:") ? store.getSymbolById(e.fromId, txId) : null;
        addCandidate(
          {
            path: e.fromPath,
            ...(sym ? { name: sym.name, lineStart: sym.lineStart, lineEnd: sym.lineEnd } : {}),
            callLine: typeof e.data?.line === "number" ? e.data.line : undefined,
            reason: "indirect_call",
            confidence: e.confidence,
          },
          1,
        );
      }
    }

    // Tier 2: Test symbols in FTS matching target name tokens (catches e.g. `test_teardown_multiple_failures`)
    const leafTokens = tokenizeIdent(rootObj.name.split(".").pop() ?? rootObj.name);
    if (leafTokens.length > 0) {
      const ftsQuery = leafTokens.slice(0, 3).join(" ");
      for (const hit of store.searchFts(ftsQuery, { asOfTx: txId, limit: 30 })) {
        if (!isTestPath(hit.symbol.path)) continue;
        addCandidate(
          {
            path: hit.symbol.path,
            name: hit.symbol.name,
            lineStart: hit.symbol.lineStart,
            lineEnd: hit.symbol.lineEnd,
            reason: "fts_match",
          },
          2,
        );
      }
    }

    // Tier 3: Git co-changed test files
    for (const co of graphOut.coChanges) {
      if (!isTestPath(co.path)) continue;
      addCandidate({ path: co.path, reason: "co_change", confidence: co.confidence }, 3);
    }

    candidates.sort((a, b) => {
      if (intent === "debug" && b.score !== a.score) return b.score - a.score;
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (b.score !== a.score) return b.score - a.score;
      return a.path.localeCompare(b.path) || (a.lineStart ?? 0) - (b.lineStart ?? 0);
    });

    let ftsIncluded = 0;
    for (const c of candidates) {
      if (relevantTests.length >= profile.maxTests) break;
      if (c.reason === "fts_match") {
        if (ftsIncluded >= 1) continue;
        ftsIncluded++;
      }
      const { tier: _t, score: _s, ...info } = c;
      relevantTests.push(info);
    }
  }

  // 3. Explicitly unresolved calls inside the target
  const unresolvedCalls: UnresolvedCallInfo[] = [];
  if (fileRec) {
    const cas = store.getCasFile(fileRec.fileHash);
    if (cas) {
      const targetSymName = resolved.kind === "symbol" ? resolved.sym.name : null;
      const rawCalls = cas.calls.filter((c) =>
        targetSymName ? c.callerQualifiedName === targetSymName : c.callerQualifiedName === null,
      );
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

  // 4. Read disk lines (for debugPaths & source) + compute incremental metadata dedup hash
  let source: InvestigateSource | undefined;
  let debugPaths: DebugPathEntry[] | undefined;
  let diskAllLines: string[] | null = null;
  let diskError: string | null = null;

  if (fileRec && (includeSource || intent === "debug")) {
    try {
      const bytes = readFileSync(join(projectRoot, rootPath));
      if (isPinned && computeCasKey(fileRec.language, bytes) !== fileRec.fileHash) {
        diskError = "file content on disk differs from pinned snapshot hash";
      } else {
        diskAllLines = bytes.toString("utf-8").split("\n");
      }
    } catch {
      diskError = "file unreadable on disk";
    }

    if (intent === "debug" && diskAllLines) {
      const dp = extractDebugPaths(diskAllLines, lineStart, lineEnd);
      if (dp.length > 0) debugPaths = dp;
    }
  }

  // Incremental metadata deduplication per (sessionId, targetId, intent)
  let metadataStatus: InvestigateOutput["metadataStatus"] = "fresh";
  let metadataPreviousTxId: number | undefined;
  const hasMetadata =
    outgoing.length > 0 ||
    incoming.length > 0 ||
    relevantTests.length > 0 ||
    unresolvedCalls.length > 0 ||
    (debugPaths !== undefined && debugPaths.length > 0);
  if (input.sessionId && !isPinned && hasMetadata) {
    // A larger compact response may expose metadata clipped in a smaller one.
    const metaHash = String(maxBudget) + ":" + computeMetadataHash({ outgoing, incoming, relevantTests, unresolvedCalls, debugPaths });
    const prevMeta = store.getInvestigateMeta(input.sessionId, rootId, intent);
    if (prevMeta && prevMeta.metadataHash === metaHash) {
      metadataStatus = "unchanged_in_session";
      metadataPreviousTxId = prevMeta.txId;
    } else {
      metadataStatus = prevMeta ? "modified_since_session" : "fresh";
      if (prevMeta) metadataPreviousTxId = prevMeta.txId;
      store.recordInvestigateMeta(input.sessionId, rootId, intent, metaHash, txId);
    }
  }

  // 5. Budget-exact source delivery (with --no-source, large-class skeleton, & interval-based session dedup)
  if (fileRec) {
    const targetBodyHash = resolved.kind === "symbol" ? resolved.sym.bodyHash : fileRec.fileHash;
    const totalTargetLines = Math.max(0, lineEnd - lineStart + 1);
    const isLargeClass =
      resolved.kind === "symbol" &&
      (resolved.sym.kind === "class" || resolved.sym.kind === "struct" || resolved.sym.kind === "interface") &&
      totalTargetLines > LARGE_CLASS_LINE_THRESHOLD &&
      !expandClass;

    if (!includeSource) {
      source = {
        status: "omitted",
        path: rootPath,
        lineStart,
        lineEnd,
        totalLines: totalTargetLines,
        fileHash: targetBodyHash.slice(0, 8),
        note: "source omitted (--no-source)",
      };
    } else if (isLargeClass) {
      const symName = resolved.sym.name;
      const syms = store.getSymbols({ asOfTx: txId, path: rootPath });
      const members = syms.filter((s) => s.name === symName || s.name.startsWith(`${symName}.`));
      const skeletonLines: string[] = [];
      for (const s of members) {
        const depthDelta = s.name === symName ? 0 : Math.max(1, s.name.split(".").length - symName.split(".").length);
        const indent = "  ".repeat(depthDelta);
        const docTag = s.doc ? `  # ${s.doc}` : "";
        skeletonLines.push(`${indent}L${s.lineStart}-${s.lineEnd}  ${s.kind} ${s.signature}${docTag}`);
      }
      source = {
        status: "class_skeleton",
        path: rootPath,
        lineStart,
        lineEnd,
        totalLines: totalTargetLines,
        fileHash: targetBodyHash.slice(0, 8),
        skeletonLines,
        note: `large ${resolved.sym.kind} (${totalTargetLines}L): showing member skeleton; pass --expand-class or target ${symName}.<method> for full body`,
      };
    } else {
      const ledger = input.sessionId ? store.getReadLedger(input.sessionId) : [];
      const priorForFile = ledger.filter((r) => r.path === rootPath);
      const freshPriorEntries = priorForFile.filter(
        (r) => r.bodyHash === targetBodyHash || r.bodyHash === fileRec.fileHash,
      );
      const alreadyDelivered = mergeIntervals(
        freshPriorEntries
          .map((r): [number, number] => [Math.max(lineStart, r.lineStart), Math.min(lineEnd, r.lineEnd)])
          .filter(([s, e]) => s <= e),
      );
      const missingRanges = subtractIntervals([lineStart, lineEnd], alreadyDelivered);
      const latestFreshTx =
        freshPriorEntries.length > 0 ? Math.max(...freshPriorEntries.map((r) => r.txId)) : undefined;
      const olderModifiedPrior =
        freshPriorEntries.length === 0
          ? priorForFile.find((r) => r.lineStart <= lineEnd && r.lineEnd >= lineStart)
          : undefined;

      if (missingRanges.length === 0) {
        source = {
          status: "unchanged_in_session",
          path: rootPath,
          lineStart,
          lineEnd,
          totalLines: totalTargetLines,
          fileHash: targetBodyHash.slice(0, 8),
          previousTxId: latestFreshTx,
          alreadyDeliveredRanges: alreadyDelivered,
          note: `unchanged since delivered at tx:${latestFreshTx ?? "?"} in session ${input.sessionId}`,
        };
      } else if (diskError || !diskAllLines) {
        source = {
          status: "unavailable",
          path: rootPath,
          lineStart,
          lineEnd,
          totalLines: totalTargetLines,
          fileHash: targetBodyHash.slice(0, 8),
          note: diskError ?? "file unreadable on disk",
        };
      } else {
        const reservedNonSource = estimateMetadataBytes(
          {
            txId,
            intent,
            overloadsSkipped: resolved.kind === "symbol" ? resolved.overloadsSkipped : undefined,
            metadataUnchanged: metadataStatus === "unchanged_in_session",
            root: rootObj,
            debugPaths,
            outgoing,
            incoming,
            relevantTests,
            unresolvedCalls,
          },
          maxBudget,
        );
        const sourceByteBudget = Math.max(256, maxBudget - reservedNonSource);
        const sourceHeaderReserve = 140;
        const lineByteBudget = Math.max(120, sourceByteBudget - sourceHeaderReserve);

        const deliveredLines: Array<{ line: number; text: string }> = [];
        let bytesUsed = 0;
        let hitBudget = false;

        for (const [ms, me] of missingRanges) {
          const clampedEnd = Math.min(diskAllLines.length, me);
          for (let ln = Math.max(1, ms); ln <= clampedEnd; ln++) {
            const text = diskAllLines[ln - 1];
            const formattedLineBytes = Buffer.byteLength(`L${ln}: ${text}`, "utf-8") + 1;
            if (deliveredLines.length > 0 && bytesUsed + formattedLineBytes > lineByteBudget) {
              hitBudget = true;
              break;
            }
            deliveredLines.push({ line: ln, text });
            bytesUsed += formattedLineBytes;
          }
          if (hitBudget) break;
        }

        const deliveredRanges = groupContiguousLines(deliveredLines);
        const allNowDelivered = mergeIntervals([...alreadyDelivered, ...deliveredRanges]);
        const remainingRanges = subtractIntervals([lineStart, lineEnd], allNowDelivered);
        const remainingLineCount = remainingRanges.reduce((sum, [s, e]) => sum + (e - s + 1), 0);

        const status: InvestigateSource["status"] =
          alreadyDelivered.length > 0
            ? "partial_in_session"
            : olderModifiedPrior
              ? "modified_since_session"
              : "fresh";

        source = {
          status,
          path: rootPath,
          lineStart,
          lineEnd,
          totalLines: totalTargetLines,
          fileHash: targetBodyHash.slice(0, 8),
          ...(latestFreshTx !== undefined
            ? { previousTxId: latestFreshTx }
            : olderModifiedPrior
              ? { previousTxId: olderModifiedPrior.txId }
              : {}),
          ...(alreadyDelivered.length > 0 ? { alreadyDeliveredRanges: alreadyDelivered } : {}),
          ...(deliveredRanges.length > 0 ? { deliveredRanges } : {}),
          ...(remainingRanges.length > 0 ? { remainingRanges } : {}),
          lines: deliveredLines,
          ...(remainingLineCount > 0 ? { truncatedLines: remainingLineCount } : {}),
        };

        // Record ONLY the exact contiguous ranges that ACTUALLY survived the final byte budget!
        if (input.sessionId && !isPinned && deliveredRanges.length > 0) {
          for (const [ds, de] of deliveredRanges) {
            store.recordRead({
              sessionId: input.sessionId,
              path: rootPath,
              lineStart: ds,
              lineEnd: de,
              bodyHash: targetBodyHash,
              txId,
            });
          }
        }
      }
    }
  }

  return {
    txId,
    status: "ok",
    target,
    intent,
    budget: maxBudget,
    ...(resolved.kind === "symbol" && resolved.overloadsSkipped ? { overloadsSkipped: resolved.overloadsSkipped } : {}),
    ...(hasMetadata ? { metadataStatus } : {}),
    ...(metadataPreviousTxId !== undefined ? { metadataPreviousTxId } : {}),
    root: rootObj,
    source,
    ...(debugPaths && debugPaths.length > 0 ? { debugPaths } : {}),
    outgoing,
    incoming,
    relevantTests,
    unresolvedCalls,
  };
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
  const totalBudget = Math.max(512, Math.min(65536, input.budget ?? input.maxBytes ?? 4096));
  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const rawTargets: string[] = [];
  if (input.targets && input.targets.length > 0) {
    for (const t of input.targets) {
      const tr = t.trim();
      if (tr) rawTargets.push(tr);
    }
  }
  if (input.target && input.target.trim()) {
    const tr = input.target.trim();
    if (!rawTargets.includes(tr)) rawTargets.unshift(tr);
  }
  const uniqueTargets = [...new Set(rawTargets)].slice(0, 6);

  if (uniqueTargets.length === 0) {
    return {
      txId,
      status: "not_found",
      target: "",
      intent,
      budget: totalBudget,
      outgoing: [],
      incoming: [],
      relevantTests: [],
      unresolvedCalls: [],
    };
  }

  if (uniqueTargets.length === 1) {
    return runSingleInvestigate(store, sync, projectRoot, uniqueTargets[0], txId, isPinned, totalBudget, input);
  }

  const perTargetBudget = Math.max(512, Math.floor((totalBudget - 96) / uniqueTargets.length));
  const batch = uniqueTargets.map((t) =>
    runSingleInvestigate(store, sync, projectRoot, t, txId, isPinned, perTargetBudget, input),
  );

  return {
    txId,
    status: batch.some((b) => b.status === "ok") ? "ok" : batch[0].status,
    target: uniqueTargets.join(" | "),
    intent,
    budget: totalBudget,
    outgoing: batch.flatMap((b) => b.outgoing),
    incoming: batch.flatMap((b) => b.incoming),
    relevantTests: batch.flatMap((b) => b.relevantTests),
    unresolvedCalls: batch.flatMap((b) => b.unresolvedCalls),
    batch,
  };
}
