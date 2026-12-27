/**
 * `codemesh_locate` — Multi-index unified locator (Exact B-Tree + FTS5 + Trigram +
 * Span-Projected Body Search).
 *
 * Eliminates the v1 blind spot where symbol-only search missed body text, error
 * strings, attributes, or dynamic receiver calls. Separates Definitions from
 * References and projects every raw body hit onto its enclosing indexed symbol.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ResolvedNote, SymbolKind } from "../engine/types.js";
export interface LocateInput {
    query: string;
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
}
export declare function queryLocate(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, input: LocateInput): LocateOutput;
