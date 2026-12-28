/**
 * `codemesh_tx` — MVCC transaction status, snapshot history, and structural diffs.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { SessionRecord, TxDiff, TxRecord } from "../engine/types.js";
import { computeCasKey } from "../indexer/parser.js";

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
  /** Inline bounded source lines for up to 5 small modified/added symbols (default: true). */
  includeBody?: boolean;
}

const MAX_INLINE_SYMBOLS = 5;
const MAX_LINES_PER_SYMBOL = 30;
const MAX_TOTAL_INLINE_LINES = 80;

function attachVerifiedBodyPreviews(
  store: CodeMeshStore,
  projectRoot: string,
  diff: TxDiff,
  toTx: number,
): void {
  if (toTx !== store.getHeadTx()) return;
  const candidates = diff.symbols.filter(
    (s) => (s.status === "modified" || s.status === "added") && s.newSpan !== undefined,
  );
  if (candidates.length === 0 || candidates.length > MAX_INLINE_SYMBOLS) return;

  const fileLinesCache = new Map<string, string[] | null>();
  let totalLines = 0;

  for (const sym of candidates) {
    const [start, end] = sym.newSpan!;
    const spanLen = end - start + 1;
    if (spanLen <= 0 || spanLen > MAX_LINES_PER_SYMBOL) continue;
    if (totalLines + spanLen > MAX_TOTAL_INLINE_LINES) break;

    let lines = fileLinesCache.get(sym.path);
    if (lines === undefined) {
      const txFile = store.getFile(sym.path, toTx);
      if (!txFile) {
        lines = null;
      } else {
        try {
          const bytes = readFileSync(join(projectRoot, sym.path));
          if (computeCasKey(txFile.language, bytes) === txFile.fileHash) {
            lines = bytes.toString("utf-8").split("\n");
          } else {
            lines = null;
          }
        } catch {
          lines = null;
        }
      }
      fileLinesCache.set(sym.path, lines);
    }
    if (!lines) continue;

    const slice: string[] = [];
    for (let ln = start; ln <= end && ln <= lines.length; ln++) {
      slice.push(`${ln}: ${lines[ln - 1]}`);
    }
    if (slice.length > 0) {
      sym.bodyPreview = slice.join("\n");
      totalLines += slice.length;
    }
  }
}

export function queryTxDiff(
  store: CodeMeshStore,
  sync: SyncEngine,
  projectRoot: string,
  input: TxDiffInput,
): TxDiff {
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
