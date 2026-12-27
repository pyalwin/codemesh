/**
 * `codemesh_tx` — MVCC transaction status, snapshot history, and structural diffs.
 */
export function queryTxStatus(store, sync, sessionId) {
    const headTx = sync.ensureSynced();
    if (sessionId)
        store.touchSession(sessionId, headTx);
    const liveFiles = store.db.prepare("SELECT COUNT(*) AS c FROM tx_files WHERE xmax IS NULL").get().c;
    const liveSymbols = store.db.prepare("SELECT COUNT(*) AS c FROM tx_symbols WHERE xmax IS NULL").get().c;
    const liveEdges = store.db.prepare("SELECT COUNT(*) AS c FROM tx_edges WHERE xmax IS NULL").get().c;
    const casFilesCached = store.db.prepare("SELECT COUNT(*) AS c FROM cas_files").get().c;
    const pinnedNotes = store.db.prepare("SELECT COUNT(*) AS c FROM memory_notes").get().c;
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
export function queryTxDiff(store, sync, input) {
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
//# sourceMappingURL=tx.js.map