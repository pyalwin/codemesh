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
export declare function queryOutline(store: CodeMeshStore, sync: SyncEngine, input: OutlineInput): OutlineOutput;
