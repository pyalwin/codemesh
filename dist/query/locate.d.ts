/**
 * `codemesh_locate` — Multi-index unified locator (Exact B-Tree + FTS5 + Trigram +
 * Span-Projected Body Search) with MVCC snapshot isolation and multi-query batching.
 *
 * Eliminates the v1 blind spot where symbol-only search missed body text, error
 * strings, attributes, or dynamic receiver calls. Separates Definitions from
 * References and projects every raw body hit onto its enclosing indexed symbol.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ResolvedNote, SymbolKind } from "../engine/types.js";
export interface LocateInput {
    /** Single query string (symbol name, path:Symbol, concept, or literal text). */
    query?: string;
    /** Batch up to 8 queries in one turn to avoid sequential search round-trips. */
    queries?: string[];
    path?: string;
    kind?: SymbolKind;
    limit?: number;
    includeReferences?: boolean;
    asOfTx?: number;
    sessionId?: string;
    maxBytes?: number;
}
export interface LocatedDefinition {
    id: string;
    path: string;
    name: string;
    kind: SymbolKind;
    lineStart: number;
    lineEnd: number;
    signature: string;
    doc: string;
    matchReason: "exact_id" | "exact_name" | "exact_leaf" | "fts" | "trigram";
    incoming: number;
    outgoing: number;
    notes: ResolvedNote[];
}
export interface LocatedReference {
    path: string;
    line: number;
    snippet: string;
    enclosingSymbol: {
        id: string;
        name: string;
        kind: SymbolKind;
        lineStart: number;
        lineEnd: number;
    } | null;
}
export interface LocateOutput {
    txId: number;
    query: string;
    definitions: LocatedDefinition[];
    totalDefinitions: number;
    references: LocatedReference[];
    totalReferences: number;
    /** True when body reference search was skipped or filtered to preserve pinned `asOfTx` snapshot isolation. */
    referencesIncomplete?: boolean;
    /** Count of files on disk whose content no longer matched the pinned `asOfTx` snapshot. */
    skippedStaleFiles?: number;
    referencesNote?: string;
    /** Present when multiple queries were passed in `queries`. */
    batch?: LocateOutput[];
}
export declare function queryLocate(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, input: LocateInput): LocateOutput;
