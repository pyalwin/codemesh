/**
 * `codemesh_tx` — MVCC transaction status, snapshot history, and structural diffs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeCasKey } from "../indexer/parser.js";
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
const MAX_INLINE_SYMBOLS = 5;
const MAX_LINES_PER_SYMBOL = 30;
const MAX_TOTAL_INLINE_LINES = 80;
function attachVerifiedBodyPreviews(store, projectRoot, diff, toTx) {
    if (toTx !== store.getHeadTx())
        return;
    const candidates = diff.symbols.filter((s) => (s.status === "modified" || s.status === "added") && s.newSpan !== undefined);
    if (candidates.length === 0 || candidates.length > MAX_INLINE_SYMBOLS)
        return;
    const fileLinesCache = new Map();
    let totalLines = 0;
    for (const sym of candidates) {
        const [start, end] = sym.newSpan;
        const spanLen = end - start + 1;
        if (spanLen <= 0 || spanLen > MAX_LINES_PER_SYMBOL)
            continue;
        if (totalLines + spanLen > MAX_TOTAL_INLINE_LINES)
            break;
        let lines = fileLinesCache.get(sym.path);
        if (lines === undefined) {
            const txFile = store.getFile(sym.path, toTx);
            if (!txFile) {
                lines = null;
            }
            else {
                try {
                    const bytes = readFileSync(join(projectRoot, sym.path));
                    if (computeCasKey(txFile.language, bytes) === txFile.fileHash) {
                        lines = bytes.toString("utf-8").split("\n");
                    }
                    else {
                        lines = null;
                    }
                }
                catch {
                    lines = null;
                }
            }
            fileLinesCache.set(sym.path, lines);
        }
        if (!lines)
            continue;
        const slice = [];
        for (let ln = start; ln <= end && ln <= lines.length; ln++) {
            slice.push(`${ln}: ${lines[ln - 1]}`);
        }
        if (slice.length > 0) {
            sym.bodyPreview = slice.join("\n");
            totalLines += slice.length;
        }
    }
}
export function queryTxDiff(store, sync, projectRoot, input) {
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
    if (input.includeBody !== false) {
        attachVerifiedBodyPreviews(store, projectRoot, diff, headTx);
    }
    if (input.sessionId) {
        store.touchSession(input.sessionId, headTx);
    }
    return diff;
}
//# sourceMappingURL=tx.js.map