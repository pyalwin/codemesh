/**
 * `codemesh_tx` — MVCC transaction status, snapshot history, and structural diffs.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { SessionRecord, TxDiff, TxRecord } from "../engine/types.js";
export interface TxStatusOutput {
    headTx: number;
    liveFiles: number;
    liveSymbols: number;
    liveEdges: number;
    casFilesCached: number;
    pinnedNotes: number;
    activeSessions: SessionRecord[];
    recentTransactions: TxRecord[];
}
export declare function queryTxStatus(store: CodeMeshStore, sync: SyncEngine, sessionId?: string): TxStatusOutput;
export interface TxDiffInput {
    sinceTx?: number;
    toTx?: number;
    path?: string;
    sessionId?: string;
}
export declare function queryTxDiff(store: CodeMeshStore, sync: SyncEngine, input: TxDiffInput): TxDiff;
