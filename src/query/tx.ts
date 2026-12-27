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

export function queryTxStatus(store: CodeMeshStore, sync: SyncEngine, sessionId?: string): TxStatusOutput {
  const headTx = sync.ensureSynced();
  if (sessionId) store.touchSession(sessionId, headTx);

  const liveFiles = (store.db.prepare("SELECT COUNT(*) AS c FROM tx_files WHERE xmax IS NULL").get() as { c: number }).c;
  const liveSymbols = (store.db.prepare("SELECT COUNT(*) AS c FROM tx_symbols WHERE xmax IS NULL").get() as { c: number }).c;
  const liveEdges = (store.db.prepare("SELECT COUNT(*) AS c FROM tx_edges WHERE xmax IS NULL").get() as { c: number }).c;
  const casFilesCached = (store.db.prepare("SELECT COUNT(*) AS c FROM cas_files").get() as { c: number }).c;
  const pinnedNotes = (store.db.prepare("SELECT COUNT(*) AS c FROM memory_notes").get() as { c: number }).c;

  return {
    headTx,
    liveFiles,
    liveSymbols,
    liveEdges,
    casFilesCached,
    pinnedNotes,
    activeSessions: store.listSessions(true),
    recentTransactions: store.listTransactions(10),
  };
}

export interface TxDiffInput {
  sinceTx?: number;
  toTx?: number;
  path?: string;
  sessionId?: string;
}

export function queryTxDiff(store: CodeMeshStore, sync: SyncEngine, input: TxDiffInput): TxDiff {
  const headTx = input.toTx !== undefined ? input.toTx : sync.ensureSynced();

  let sinceTx = input.sinceTx;
  if (sinceTx === undefined && input.sessionId) {
    const sess = store.getSession(input.sessionId);
    sinceTx = sess ? sess.lastSeenTx : Math.max(0, headTx - 1);
  }
  if (sinceTx === undefined) {
    sinceTx = Math.max(0, headTx - 1);
  }

  const diff = store.computeDiff(sinceTx, headTx, input.path);

  if (input.sessionId) {
    store.touchSession(input.sessionId, headTx);
  }
  return diff;
}
