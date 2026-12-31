/**
 * Automatic zero-LLM context selector (v2.6.0).
 *
 * Extracts file paths, backticked/CamelCase/snake_case identifiers, and sibling
 * prefix stems directly from a user task prompt, ranks symbols across the live
 * MVCC index + resolved 1-hop `calls` graph, deduplicates spans already present
 * in the session's `read_ledger`, attaches compact MVCC `tx diff` deltas on
 * follow-up turns, and packs exact numbered source lines strictly within a
 * UTF-8 budget. Zero LLM calls.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { FailureGroup, TxDiff } from "../engine/types.js";
export interface TaskSignals {
    files: string[];
    identifiers: string[];
    siblingStems: string[];
    ftsTerms: string[];
}
export interface SelectContextInput {
    task: string;
    sessionId?: string;
    budget?: number;
    sinceTx?: number;
    maxSymbols?: number;
    includeDiff?: boolean;
    includeTests?: boolean;
}
export interface SelectedSymbolEntry {
    symbolId: string;
    path: string;
    name: string;
    lineStart: number;
    lineEnd: number;
    deliveredStart: number;
    deliveredEnd: number;
    score: number;
    reasons: string[];
    inSession: boolean;
    excerpt: string;
    clipped: boolean;
}
export interface TestAnchor {
    path: string;
    name: string;
    lineStart: number;
    lineEnd: number;
}
export interface SelectContextOutput {
    txId: number;
    sessionId?: string;
    sinceTx?: number;
    diff?: TxDiff;
    diffText?: string;
    symbols: SelectedSymbolEntry[];
    testAnchors: TestAnchor[];
    signals: TaskSignals;
    budget: number;
    bytesUsed: number;
    elapsedMs: number;
}
/**
 * Extract explicit file paths, identifiers, CamelCase/snake_case sibling stems,
 * and FTS terms deterministically from natural-language task instructions.
 */
export declare function extractTaskSignals(task: string): TaskSignals;
export declare function selectContext(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, input: SelectContextInput): SelectContextOutput;
export declare function formatSelectedContext(out: SelectContextOutput, maxBytes?: number): string;
/**
 * Link top 1-2 failure locations from a compressed observation directly to
 * their enclosing source symbol (or ±12 lines around the failing line).
 */
export declare function linkFailureContext(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, failureGroups: FailureGroup[], maxBytes?: number): string | null;
