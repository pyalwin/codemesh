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
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { EdgeConfidence, ResolvedNote, SymbolKind } from "../engine/types.js";
import { type GraphHop } from "./graph.js";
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
    lines?: Array<{
        line: number;
        text: string;
    }>;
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
export declare function queryInvestigate(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, input: InvestigateInput): InvestigateOutput;
