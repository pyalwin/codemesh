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
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { EdgeConfidence, ResolvedNote, SymbolKind } from "../engine/types.js";
import { type GraphHop } from "./graph.js";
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
    status: "fresh" | "partial_in_session" | "unchanged_in_session" | "modified_since_session" | "class_skeleton" | "omitted" | "unavailable";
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
    lines?: Array<{
        line: number;
        text: string;
    }>;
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
export declare function getIntentProfile(intent: InvestigateIntent): IntentBudgetProfile;
/** Subtract a set of delivered `[start, end]` inclusive intervals from `[rangeStart, rangeEnd]`. */
export declare function subtractIntervals(range: [number, number], delivered: Array<[number, number]>): Array<[number, number]>;
/** Merge overlapping/adjacent inclusive line intervals without mutating input tuples. */
export declare function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]>;
export declare function queryInvestigate(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, input: InvestigateInput): InvestigateOutput;
