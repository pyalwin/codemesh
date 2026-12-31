/**
 * CodeMeshEngine — Embeddable MVCC + CAS Codebase Navigation Memory Engine.
 *
 * Clean core facade consumed identically by MCP server, CLI, tests, and any
 * future coding-agent harness or daemon.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { CodeMeshStore } from "./mvcc.js";
import { SyncEngine } from "./sync.js";
import { ContextManager, evaluateCompaction, selectContext, } from "../context/index.js";
import { queryAtlas } from "../query/atlas.js";
import { queryLocate } from "../query/locate.js";
import { queryOutline } from "../query/outline.js";
import { queryGraph } from "../query/graph.js";
import { queryInvestigate } from "../query/investigate.js";
import { queryRead, recordExternalRead, } from "../query/read.js";
import { queryTxDiff, queryTxStatus } from "../query/tx.js";
import { listMemoryNotes, pinMemoryNote, } from "../query/memory.js";
export class CodeMeshEngine {
    projectRoot;
    dbPath;
    store;
    syncEngine;
    constructor(options) {
        this.projectRoot = options.projectRoot;
        this.dbPath = options.dbPath ?? join(options.projectRoot, ".codemesh", "codemesh.db");
        if (this.dbPath !== ":memory:") {
            mkdirSync(dirname(this.dbPath), { recursive: true });
        }
        this.store = new CodeMeshStore(this.dbPath);
        this.syncEngine = new SyncEngine(this.store, this.projectRoot);
    }
    close() {
        this.store.close();
    }
    // ─── Write / Lifecycle ────────────────────────────────────────────
    sync(options) {
        return this.syncEngine.sync(options);
    }
    gc(keepLastTx = 100) {
        return this.store.gc(keepLastTx);
    }
    // ─── Navigation & Source-Backed Investigation Primitives ──────────
    atlas(input) {
        return queryAtlas(this.store, this.syncEngine, input);
    }
    locate(input) {
        return queryLocate(this.store, this.syncEngine, this.projectRoot, input);
    }
    outline(input) {
        return queryOutline(this.store, this.syncEngine, input);
    }
    graph(input) {
        return queryGraph(this.store, this.syncEngine, input);
    }
    investigate(input) {
        return queryInvestigate(this.store, this.syncEngine, this.projectRoot, input);
    }
    read(input) {
        return queryRead(this.store, this.syncEngine, this.projectRoot, input);
    }
    recordExternalRead(input) {
        return recordExternalRead(this.store, this.syncEngine, input);
    }
    txStatus(sessionId) {
        return queryTxStatus(this.store, this.syncEngine, sessionId);
    }
    txDiff(input) {
        return queryTxDiff(this.store, this.syncEngine, this.projectRoot, input);
    }
    pin(input) {
        return pinMemoryNote(this.store, this.syncEngine, input);
    }
    notes(input) {
        return listMemoryNotes(this.store, this.syncEngine, input);
    }
    // ─── Harness Seam: Sessions & Read Ledger ─────────────────────────
    touchSession(sessionId, lastSeenTx, contextEpoch) {
        const tx = lastSeenTx ?? this.store.getHeadTx();
        return this.store.touchSession(sessionId, tx, contextEpoch);
    }
    closeSession(sessionId) {
        this.store.closeSession(sessionId);
    }
    recordRead(entry) {
        this.store.recordRead(entry);
    }
    getReadLedger(sessionId) {
        return this.store.getReadLedger(sessionId);
    }
    clearReadLedger(sessionId, path) {
        this.store.clearReadLedger(sessionId, path);
    }
    // ─── Context Manager & External Observation Archive (v2.5) ────────
    context(sessionId) {
        return new ContextManager(this.store, this.syncEngine, this.projectRoot, sessionId);
    }
    recordObservation(sessionId, input) {
        return this.context(sessionId).recordObservation(input);
    }
    getObservation(sessionId, obsId, opts) {
        return this.context(sessionId).getObservation(obsId, opts);
    }
    listObservations(sessionId, limit = 50) {
        return this.context(sessionId).listObservations(limit);
    }
    selectContext(input) {
        return selectContext(this.store, this.syncEngine, this.projectRoot, input);
    }
    evaluateCompaction(input, config) {
        return evaluateCompaction(input, config);
    }
}
export * from "./types.js";
export * from "../context/index.js";
//# sourceMappingURL=index.js.map