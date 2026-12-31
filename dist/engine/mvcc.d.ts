/**
 * CodeMeshStore — Versioned CAS + MVCC Code Navigation Index on SQLite WAL.
 *
 * Implements `(xmin, xmax)` snapshot visibility:
 *   xmin <= snapshotTx AND (xmax IS NULL OR xmax > snapshotTx)
 * with partial live indexes (`WHERE xmax IS NULL`) for O(1) HEAD reads,
 * content-addressed AST storage (CAS) keyed by file SHA-256, structural delta
 * diffing (`MODIFIED` vs `MOVED` vs `ADDED` vs `DELETED`), hash-pinned memory
 * notes, session watermarks, and xmin-horizon-safe garbage collection.
 */
import Database from "better-sqlite3";
import type { CasFileFacts, CompressedObservationSummary, ContextEntryKind, ContextEntryRecord, ContextEntryStatus, ContextStateRecord, EdgeType, GcResult, MemoryNote, NoteStatus, ObservationKind, ObservationMeta, ObservationRecord, ObservationSlice, ProxyRewriteRecord, ReadLedgerEntry, ResolvedNote, SessionRecord, SymbolKind, TxDiff, TxEdge, TxFile, TxKind, TxRecord, TxSymbol, WorkingSetItem, WorkingSetState } from "./types.js";
export declare class CodeMeshStore {
    readonly db: Database.Database;
    readonly dbPath: string;
    constructor(dbPath: string);
    close(): void;
    /** Run a write block inside an atomic SQLite `BEGIN IMMEDIATE` transaction. */
    runAtomic<T>(fn: () => T): T;
    getMeta(key: string): string | null;
    setMeta(key: string, value: string): void;
    getHeadTx(): number;
    getTransaction(txId: number): TxRecord | null;
    listTransactions(limit?: number): TxRecord[];
    createTransaction(kind: TxKind, summary: string, gitHead?: string | null): number;
    hasCasFile(fileHash: string): boolean;
    getCasFile(fileHash: string): CasFileFacts | null;
    putCasFile(facts: CasFileFacts): void;
    private visWhere;
    getFiles(asOfTx?: number, pathPrefix?: string): TxFile[];
    getFile(path: string, asOfTx?: number): TxFile | null;
    getSymbols(opts?: {
        asOfTx?: number;
        path?: string;
        pathPrefix?: string;
        name?: string;
        leafName?: string;
        kind?: SymbolKind;
    }): TxSymbol[];
    getSymbolById(id: string, asOfTx?: number): TxSymbol | null;
    /**
     * Project a raw `(path, line)` coordinate onto its narrowest enclosing indexed symbol.
     * Powers span-projected body search so every `rg` hit identifies its exact owner symbol.
     */
    findEnclosingSymbol(path: string, line: number, asOfTx?: number): TxSymbol | null;
    getEdges(opts?: {
        asOfTx?: number;
        fromId?: string;
        toId?: string;
        types?: EdgeType[];
        fromPath?: string;
        toPath?: string;
    }): TxEdge[];
    getEdgeCounts(symbolIds: string[], asOfTx?: number): Map<string, {
        incoming: number;
        outgoing: number;
    }>;
    searchFts(query: string, opts?: {
        asOfTx?: number;
        pathPrefix?: string;
        kind?: SymbolKind;
        limit?: number;
    }): Array<{
        symbol: TxSymbol;
        rank: number;
        matchedField: string;
    }>;
    searchTrigrams(query: string, opts?: {
        asOfTx?: number;
        pathPrefix?: string;
        kind?: SymbolKind;
        limit?: number;
        minRatio?: number;
    }): Array<{
        symbol: TxSymbol;
        ratio: number;
    }>;
    private searchSnapshotFallback;
    /**
     * Close live MVCC rows (`xmax = txId`) for all specified file paths and remove
     * their entries from the HEAD FTS5/trigram search indexes.
     * When `preserveIncomingEdges` is true (body-only edit with identical symbol ID set),
     * incoming edges pointing into these files remain valid and untouched.
     */
    closeFileVersions(paths: string[], txId: number, preserveIncomingEdges?: boolean): void;
    /** Close live edges of specific types for specific source files (used for re-linking). */
    closeEdgesByTypes(types: EdgeType[], txId: number): void;
    insertFileVersion(file: Omit<TxFile, "xmin" | "xmax">, txId: number): void;
    insertSymbolVersions(symbols: Array<Omit<TxSymbol, "xmin" | "xmax">>, txId: number): void;
    insertEdgeVersions(edges: Array<Omit<TxEdge, "xmin" | "xmax">>, txId: number): void;
    updatePageRanks(fileRanks: Map<string, number>, symbolRanks: Map<string, number>): void;
    updateFileChurn(churn: Map<string, {
        changeCount: number;
        lastChanged: string;
    }>): void;
    /**
     * Compute the exact structural diff between two MVCC snapshots (`sinceTx -> toTx`).
     * Distinguishes `modified` (bodyHash changed -> must re-read) from `moved`
     * (same bodyHash, shifted lines -> skip re-read!).
     */
    computeDiff(sinceTx: number, toTx?: number, pathPrefix?: string): TxDiff;
    pinNote(input: {
        targetId: string;
        targetPath: string;
        targetBodyHash: string | null;
        targetFileHash: string | null;
        content: string;
        status?: NoteStatus;
        createdTx: number;
        author?: string;
    }): MemoryNote;
    listRawNotes(opts?: {
        targetId?: string;
        pathPrefix?: string;
    }): MemoryNote[];
    resolveNote(note: MemoryNote, asOfTx?: number): ResolvedNote;
    listResolvedNotes(opts?: {
        targetId?: string;
        pathPrefix?: string;
        asOfTx?: number;
    }): ResolvedNote[];
    touchSession(sessionId: string, lastSeenTx: number, contextEpoch?: string): SessionRecord;
    closeSession(sessionId: string): void;
    getSession(sessionId: string): SessionRecord | null;
    listSessions(activeOnly?: boolean): SessionRecord[];
    recordRead(entry: Omit<ReadLedgerEntry, "readAt">): void;
    getReadLedger(sessionId: string): ReadLedgerEntry[];
    clearReadLedger(sessionId: string, path?: string): void;
    getInvestigateMeta(sessionId: string, targetId: string, intent: string): {
        metadataHash: string;
        txId: number;
        deliveredAt: string;
    } | null;
    recordInvestigateMeta(sessionId: string, targetId: string, intent: string, metadataHash: string, txId: number): void;
    private ensureSession;
    insertObservation(input: {
        sessionId: string;
        txId: number;
        kind: ObservationKind;
        command?: string | null;
        rawText: string;
        summaryText: string;
        summaryJson: CompressedObservationSummary;
    }): ObservationRecord;
    getObservation(sessionId: string, obsId: string): ObservationRecord | null;
    getObservationSlice(sessionId: string, obsId: string, lineStart?: number, maxLines?: number, grep?: string): ObservationSlice | null;
    listObservations(sessionId: string, limit?: number): ObservationMeta[];
    getContextState(sessionId: string): ContextStateRecord | null;
    upsertContextState(input: Omit<ContextStateRecord, "updatedAt">): ContextStateRecord;
    updateContextCheckpoint(sessionId: string, checkpointText: string, checkpointTurn: number, checkpointTx: number): void;
    incrementContextTurn(sessionId: string): number;
    insertContextEntry(input: {
        sessionId: string;
        kind: ContextEntryKind;
        content: string;
        status?: ContextEntryStatus;
        createdTurn: number;
        createdTx: number;
    }): ContextEntryRecord;
    updateContextEntryStatus(sessionId: string, entryId: number, status: ContextEntryStatus, updatedTurn: number): ContextEntryRecord | null;
    listContextEntries(sessionId: string, opts?: {
        kind?: ContextEntryKind;
        status?: ContextEntryStatus;
    }): ContextEntryRecord[];
    upsertWorkingSetItem(input: Omit<WorkingSetItem, "updatedAt">): WorkingSetItem;
    getWorkingSetItem(sessionId: string, target: string): WorkingSetItem | null;
    listWorkingSet(sessionId: string, state?: WorkingSetState): WorkingSetItem[];
    markWorkingSetEvicted(sessionId: string, target: string, evictedTurn: number, evictedTx: number): boolean;
    removeWorkingSetItem(sessionId: string, target: string): boolean;
    getProxyRewrite(sessionId: string, rewriteKey: string): ProxyRewriteRecord | null;
    putProxyRewrite(record: Omit<ProxyRewriteRecord, "createdAt">): ProxyRewriteRecord;
    getCachedView<T>(cacheKey: string, txId: number): T | null;
    putCachedView(cacheKey: string, txId: number, payload: unknown): void;
    /**
     * Prune historical dead MVCC rows older than `horizonTx` while preserving:
     * - the last `keepLastTx` transactions, AND
     * - every active session's `last_seen_tx` floor so active sessions keep their delta baseline.
     */
    gc(keepLastTx?: number): GcResult;
}
