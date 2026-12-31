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
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { applySchema } from "./schema.js";
import { OBS_ID_PLACEHOLDER } from "./types.js";
function pathBoundaryClause(column, prefix) {
    const clean = prefix.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    return {
        sql: `(${column} = ? OR (${column} >= ? AND ${column} < ?))`,
        exact: clean,
        start: `${clean}/`,
        end: `${clean}0`, // '/' is ASCII 47, '0' is ASCII 48
    };
}
function sanitizeFtsQuery(raw) {
    // Split into alphanumeric/underscore tokens and quote each to avoid FTS5 syntax errors.
    const tokens = raw
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[^a-zA-Z0-9_]+/)
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2);
    const unique = [...new Set(tokens)];
    if (unique.length === 0)
        return "";
    return unique.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");
}
function mapTxFile(r) {
    return {
        path: r.path,
        fileHash: r.file_hash,
        language: r.language,
        mtimeMs: r.mtime_ms,
        size: r.size,
        lineCount: r.line_count,
        pagerank: r.pagerank,
        churnCount: r.churn_count,
        lastChanged: r.last_changed,
        xmin: r.xmin,
        xmax: r.xmax,
    };
}
function mapTxSymbol(r) {
    return {
        id: r.id,
        path: r.path,
        name: r.name,
        leafName: r.leaf_name,
        kind: r.kind,
        lineStart: r.line_start,
        lineEnd: r.line_end,
        signature: r.signature,
        doc: r.doc,
        bodyHash: r.body_hash,
        exported: r.exported === 1,
        pagerank: r.pagerank,
        xmin: r.xmin,
        xmax: r.xmax,
    };
}
function mapTxEdge(r) {
    return {
        id: r.id,
        type: r.type,
        fromId: r.from_id,
        toId: r.to_id,
        fromPath: r.from_path,
        toPath: r.to_path,
        confidence: r.confidence,
        data: r.data ? JSON.parse(r.data) : null,
        xmin: r.xmin,
        xmax: r.xmax,
    };
}
function mapNote(r) {
    return {
        noteId: r.note_id,
        targetId: r.target_id,
        targetPath: r.target_path,
        targetBodyHash: r.target_body_hash,
        targetFileHash: r.target_file_hash,
        content: r.content,
        status: r.status,
        createdTx: r.created_tx,
        author: r.author,
        createdAt: r.created_at,
    };
}
export class CodeMeshStore {
    db;
    dbPath;
    constructor(dbPath) {
        this.dbPath = dbPath;
        this.db = new Database(dbPath);
        applySchema(this.db);
    }
    close() {
        this.db.close();
    }
    /** Run a write block inside an atomic SQLite `BEGIN IMMEDIATE` transaction. */
    runAtomic(fn) {
        const tx = this.db.transaction(fn);
        return tx.immediate();
    }
    getMeta(key) {
        const row = this.db.prepare("SELECT value FROM engine_meta WHERE key = ?").get(key);
        return row ? row.value : null;
    }
    setMeta(key, value) {
        this.db.prepare("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, ?)").run(key, value);
    }
    // ─── Transactions ─────────────────────────────────────────────────
    getHeadTx() {
        const row = this.db.prepare("SELECT COALESCE(MAX(tx_id), 0) AS head FROM transactions").get();
        return row.head;
    }
    getTransaction(txId) {
        const r = this.db
            .prepare("SELECT tx_id, parent_tx, git_head, kind, summary, created_at FROM transactions WHERE tx_id = ?")
            .get(txId);
        if (!r)
            return null;
        return {
            txId: r.tx_id,
            parentTx: r.parent_tx,
            gitHead: r.git_head,
            kind: r.kind,
            summary: r.summary,
            createdAt: r.created_at,
        };
    }
    listTransactions(limit = 20) {
        const rows = this.db
            .prepare("SELECT tx_id, parent_tx, git_head, kind, summary, created_at FROM transactions ORDER BY tx_id DESC LIMIT ?")
            .all(limit);
        return rows.map((r) => ({
            txId: r.tx_id,
            parentTx: r.parent_tx,
            gitHead: r.git_head,
            kind: r.kind,
            summary: r.summary,
            createdAt: r.created_at,
        }));
    }
    createTransaction(kind, summary, gitHead = null) {
        const head = this.getHeadTx();
        const info = this.db
            .prepare("INSERT INTO transactions (parent_tx, git_head, kind, summary, created_at) VALUES (?, ?, ?, ?, ?)")
            .run(head === 0 ? null : head, gitHead, kind, summary, new Date().toISOString());
        return Number(info.lastInsertRowid);
    }
    // ─── Layer A: Content-Addressed Fact Store (CAS) ──────────────────
    hasCasFile(fileHash) {
        const row = this.db.prepare("SELECT 1 FROM cas_files WHERE file_hash = ?").get(fileHash);
        return row !== undefined;
    }
    getCasFile(fileHash) {
        const f = this.db
            .prepare("SELECT file_hash, language, line_count, outline_text, facts_json FROM cas_files WHERE file_hash = ?")
            .get(fileHash);
        if (!f)
            return null;
        const symRows = this.db
            .prepare(`SELECT qualified_name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, scope_path, exported
         FROM cas_symbols WHERE file_hash = ? ORDER BY ord ASC`)
            .all(fileHash);
        const parsed = JSON.parse(f.facts_json);
        const symbols = symRows.map((s) => ({
            qualifiedName: s.qualified_name,
            leafName: s.leaf_name,
            kind: s.kind,
            lineStart: s.line_start,
            lineEnd: s.line_end,
            signature: s.signature,
            doc: s.doc,
            bodyHash: s.body_hash,
            scopePath: JSON.parse(s.scope_path),
            exported: s.exported === 1,
        }));
        return {
            fileHash: f.file_hash,
            language: f.language,
            lineCount: f.line_count,
            outlineText: f.outline_text,
            symbols,
            imports: parsed.imports ?? [],
            extendsList: parsed.extendsList ?? [],
            calls: parsed.calls ?? [],
        };
    }
    putCasFile(facts) {
        const existing = this.db.prepare("SELECT 1 FROM cas_files WHERE file_hash = ?").get(facts.fileHash);
        if (existing)
            return;
        this.db
            .prepare(`INSERT OR IGNORE INTO cas_files (file_hash, language, line_count, outline_text, facts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`)
            .run(facts.fileHash, facts.language, facts.lineCount, facts.outlineText, JSON.stringify({
            imports: facts.imports,
            extendsList: facts.extendsList,
            calls: facts.calls,
        }), new Date().toISOString());
        const insertSym = this.db.prepare(`INSERT OR IGNORE INTO cas_symbols
       (file_hash, ord, qualified_name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, scope_path, exported)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (let i = 0; i < facts.symbols.length; i++) {
            const s = facts.symbols[i];
            insertSym.run(facts.fileHash, i, s.qualifiedName, s.leafName, s.kind, s.lineStart, s.lineEnd, s.signature, s.doc, s.bodyHash, JSON.stringify(s.scopePath), s.exported ? 1 : 0);
        }
    }
    // ─── Layer B: MVCC Snapshot Reads ─────────────────────────────────
    visWhere(asOfTx, alias = "") {
        const p = alias ? `${alias}.` : "";
        if (asOfTx === undefined) {
            return { sql: `${p}xmax IS NULL`, params: [] };
        }
        return {
            sql: `${p}xmin <= ? AND (${p}xmax IS NULL OR ${p}xmax > ?)`,
            params: [asOfTx, asOfTx],
        };
    }
    getFiles(asOfTx, pathPrefix) {
        const vis = this.visWhere(asOfTx);
        const params = [...vis.params];
        let sql = `SELECT path, file_hash, language, mtime_ms, size, line_count, pagerank, churn_count, last_changed, xmin, xmax
               FROM tx_files WHERE ${vis.sql}`;
        if (pathPrefix) {
            const pb = pathBoundaryClause("path", pathPrefix);
            sql += ` AND ${pb.sql}`;
            params.push(pb.exact, pb.start, pb.end);
        }
        sql += " ORDER BY path ASC";
        return this.db.prepare(sql).all(...params).map(mapTxFile);
    }
    getFile(path, asOfTx) {
        const vis = this.visWhere(asOfTx);
        const row = this.db
            .prepare(`SELECT path, file_hash, language, mtime_ms, size, line_count, pagerank, churn_count, last_changed, xmin, xmax
         FROM tx_files WHERE path = ? AND ${vis.sql}`)
            .get(path, ...vis.params);
        return row ? mapTxFile(row) : null;
    }
    getSymbols(opts = {}) {
        const vis = this.visWhere(opts.asOfTx);
        const conds = [vis.sql];
        const params = [...vis.params];
        if (opts.path !== undefined) {
            conds.push("path = ?");
            params.push(opts.path);
        }
        if (opts.pathPrefix !== undefined) {
            const pb = pathBoundaryClause("path", opts.pathPrefix);
            conds.push(pb.sql);
            params.push(pb.exact, pb.start, pb.end);
        }
        if (opts.name !== undefined) {
            conds.push("name = ?");
            params.push(opts.name);
        }
        if (opts.leafName !== undefined) {
            conds.push("leaf_name = ?");
            params.push(opts.leafName);
        }
        if (opts.kind !== undefined) {
            conds.push("kind = ?");
            params.push(opts.kind);
        }
        const sql = `SELECT id, path, name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, exported, pagerank, xmin, xmax
                 FROM tx_symbols WHERE ${conds.join(" AND ")} ORDER BY path ASC, line_start ASC, id ASC`;
        return this.db.prepare(sql).all(...params).map(mapTxSymbol);
    }
    getSymbolById(id, asOfTx) {
        const vis = this.visWhere(asOfTx);
        const row = this.db
            .prepare(`SELECT id, path, name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, exported, pagerank, xmin, xmax
         FROM tx_symbols WHERE id = ? AND ${vis.sql}`)
            .get(id, ...vis.params);
        return row ? mapTxSymbol(row) : null;
    }
    /**
     * Project a raw `(path, line)` coordinate onto its narrowest enclosing indexed symbol.
     * Powers span-projected body search so every `rg` hit identifies its exact owner symbol.
     */
    findEnclosingSymbol(path, line, asOfTx) {
        const vis = this.visWhere(asOfTx);
        const row = this.db
            .prepare(`SELECT id, path, name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, exported, pagerank, xmin, xmax
         FROM tx_symbols
         WHERE path = ? AND line_start <= ? AND line_end >= ? AND ${vis.sql}
         ORDER BY (line_end - line_start) ASC, line_start DESC
         LIMIT 1`)
            .get(path, line, line, ...vis.params);
        return row ? mapTxSymbol(row) : null;
    }
    getEdges(opts = {}) {
        const vis = this.visWhere(opts.asOfTx);
        const conds = [vis.sql];
        const params = [...vis.params];
        if (opts.fromId !== undefined) {
            conds.push("from_id = ?");
            params.push(opts.fromId);
        }
        if (opts.toId !== undefined) {
            conds.push("to_id = ?");
            params.push(opts.toId);
        }
        if (opts.fromPath !== undefined) {
            conds.push("from_path = ?");
            params.push(opts.fromPath);
        }
        if (opts.toPath !== undefined) {
            conds.push("to_path = ?");
            params.push(opts.toPath);
        }
        if (opts.types && opts.types.length > 0) {
            conds.push(`type IN (${opts.types.map(() => "?").join(",")})`);
            params.push(...opts.types);
        }
        const sql = `SELECT id, type, from_id, to_id, from_path, to_path, confidence, data, xmin, xmax
                 FROM tx_edges WHERE ${conds.join(" AND ")} ORDER BY id ASC`;
        return this.db.prepare(sql).all(...params).map(mapTxEdge);
    }
    getEdgeCounts(symbolIds, asOfTx) {
        const result = new Map();
        if (symbolIds.length === 0)
            return result;
        for (const id of symbolIds)
            result.set(id, { incoming: 0, outgoing: 0 });
        const vis = this.visWhere(asOfTx);
        const placeholders = symbolIds.map(() => "?").join(",");
        const outRows = this.db
            .prepare(`SELECT from_id AS id, COUNT(*) AS cnt FROM tx_edges
         WHERE type IN ('calls', 'extends') AND from_id IN (${placeholders}) AND ${vis.sql}
         GROUP BY from_id`)
            .all(...symbolIds, ...vis.params);
        for (const r of outRows) {
            const entry = result.get(r.id);
            if (entry)
                entry.outgoing = r.cnt;
        }
        const inRows = this.db
            .prepare(`SELECT to_id AS id, COUNT(*) AS cnt FROM tx_edges
         WHERE type IN ('calls', 'extends') AND to_id IN (${placeholders}) AND ${vis.sql}
         GROUP BY to_id`)
            .all(...symbolIds, ...vis.params);
        for (const r of inRows) {
            const entry = result.get(r.id);
            if (entry)
                entry.incoming = r.cnt;
        }
        return result;
    }
    // ─── Search Indexes (FTS5 + Trigrams) ─────────────────────────────
    searchFts(query, opts = {}) {
        const ftsQuery = sanitizeFtsQuery(query);
        if (!ftsQuery)
            return [];
        const limit = opts.limit ?? 40;
        // For historical snapshot queries, fall back to direct snapshot scan on tokens.
        if (opts.asOfTx !== undefined && opts.asOfTx !== this.getHeadTx()) {
            return this.searchSnapshotFallback(query, opts);
        }
        const conds = ["symbols_fts MATCH ?", "s.xmax IS NULL"];
        const params = [ftsQuery];
        if (opts.pathPrefix) {
            const pb = pathBoundaryClause("s.path", opts.pathPrefix);
            conds.push(pb.sql);
            params.push(pb.exact, pb.start, pb.end);
        }
        if (opts.kind) {
            conds.push("s.kind = ?");
            params.push(opts.kind);
        }
        const rows = this.db
            .prepare(`SELECT s.id, s.path, s.name, s.leaf_name, s.kind, s.line_start, s.line_end,
                s.signature, s.doc, s.body_hash, s.exported, s.pagerank, s.xmin, s.xmax,
                bm25(symbols_fts, 1.0, 4.0, 5.0, 2.0, 1.5) AS score
         FROM symbols_fts
         JOIN tx_symbols s ON s.id = symbols_fts.symbol_id
         WHERE ${conds.join(" AND ")}
         ORDER BY score ASC
         LIMIT ?`)
            .all(...params, limit);
        return rows.map((r) => ({
            symbol: mapTxSymbol(r),
            // SQLite bm25 returns more-negative for better match; negate so higher is better.
            rank: -r.score,
            matchedField: "fts",
        }));
    }
    searchTrigrams(query, opts = {}) {
        const clean = query.trim().replace(/"/g, "");
        if (clean.length < 3)
            return [];
        if (opts.asOfTx !== undefined && opts.asOfTx !== this.getHeadTx())
            return [];
        const limit = opts.limit ?? 25;
        // Split multi-word queries into 3+ char substring clauses joined with OR
        const terms = clean
            .split(/\s+/)
            .filter((t) => t.length >= 3)
            .slice(0, 5);
        if (terms.length === 0)
            return [];
        const matchExpr = terms.map((t) => `"${t}"`).join(" OR ");
        const conds = ["symbols_trigram_fts MATCH ?", "s.xmax IS NULL"];
        const params = [matchExpr];
        if (opts.pathPrefix) {
            const pb = pathBoundaryClause("s.path", opts.pathPrefix);
            conds.push(pb.sql);
            params.push(pb.exact, pb.start, pb.end);
        }
        if (opts.kind) {
            conds.push("s.kind = ?");
            params.push(opts.kind);
        }
        const rows = this.db
            .prepare(`SELECT s.id, s.path, s.name, s.leaf_name, s.kind, s.line_start, s.line_end,
                s.signature, s.doc, s.body_hash, s.exported, s.pagerank, s.xmin, s.xmax,
                bm25(symbols_trigram_fts) AS score
         FROM symbols_trigram_fts
         JOIN tx_symbols s ON s.id = symbols_trigram_fts.symbol_id
         WHERE ${conds.join(" AND ")}
         ORDER BY score ASC, s.pagerank DESC
         LIMIT ?`)
            .all(...params, limit);
        return rows.map((r) => ({
            symbol: mapTxSymbol(r),
            ratio: -r.score,
        }));
    }
    searchSnapshotFallback(query, opts) {
        const tokens = query
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .toLowerCase()
            .split(/[^a-z0-9_]+/)
            .filter((t) => t.length >= 2);
        if (tokens.length === 0)
            return [];
        const symbols = this.getSymbols({ asOfTx: opts.asOfTx, pathPrefix: opts.pathPrefix, kind: opts.kind });
        const scored = [];
        for (const sym of symbols) {
            const hay = `${sym.path} ${sym.name} ${sym.signature} ${sym.doc}`.toLowerCase();
            let hits = 0;
            for (const tok of tokens) {
                if (hay.includes(tok))
                    hits++;
            }
            if (hits > 0) {
                scored.push({ symbol: sym, rank: hits / tokens.length, matchedField: "snapshot" });
            }
        }
        scored.sort((a, b) => b.rank - a.rank || b.symbol.pagerank - a.symbol.pagerank);
        return scored.slice(0, opts.limit ?? 40);
    }
    // ─── MVCC Write Operations (called inside runAtomic) ──────────────
    /**
     * Close live MVCC rows (`xmax = txId`) for all specified file paths and remove
     * their entries from the HEAD FTS5/trigram search indexes.
     * When `preserveIncomingEdges` is true (body-only edit with identical symbol ID set),
     * incoming edges pointing into these files remain valid and untouched.
     */
    closeFileVersions(paths, txId, preserveIncomingEdges = false) {
        if (paths.length === 0)
            return;
        const chunk = 400;
        for (let i = 0; i < paths.length; i += chunk) {
            const slice = paths.slice(i, i + chunk);
            const ph = slice.map(() => "?").join(",");
            // Remove from HEAD search indexes before closing symbols
            const symIds = this.db.prepare(`SELECT id FROM tx_symbols WHERE path IN (${ph}) AND xmax IS NULL`).all(...slice).map((r) => r.id);
            if (symIds.length > 0) {
                const delFts = this.db.prepare("DELETE FROM symbols_fts WHERE symbol_id = ?");
                const delTri = this.db.prepare("DELETE FROM symbols_trigram_fts WHERE symbol_id = ?");
                for (const id of symIds) {
                    delFts.run(id);
                    delTri.run(id);
                }
            }
            this.db.prepare(`UPDATE tx_files SET xmax = ? WHERE path IN (${ph}) AND xmax IS NULL`).run(txId, ...slice);
            this.db.prepare(`UPDATE tx_symbols SET xmax = ? WHERE path IN (${ph}) AND xmax IS NULL`).run(txId, ...slice);
            if (preserveIncomingEdges) {
                this.db
                    .prepare(`UPDATE tx_edges SET xmax = ? WHERE from_path IN (${ph}) AND type != 'co_changes' AND xmax IS NULL`)
                    .run(txId, ...slice);
            }
            else {
                this.db
                    .prepare(`UPDATE tx_edges SET xmax = ? WHERE (from_path IN (${ph}) OR to_path IN (${ph})) AND xmax IS NULL`)
                    .run(txId, ...slice, ...slice);
            }
        }
    }
    /** Close live edges of specific types for specific source files (used for re-linking). */
    closeEdgesByTypes(types, txId) {
        if (types.length === 0)
            return;
        const ph = types.map(() => "?").join(",");
        this.db.prepare(`UPDATE tx_edges SET xmax = ? WHERE type IN (${ph}) AND xmax IS NULL`).run(txId, ...types);
    }
    insertFileVersion(file, txId) {
        this.db
            .prepare(`INSERT INTO tx_files
         (path, file_hash, language, mtime_ms, size, line_count, pagerank, churn_count, last_changed, xmin, xmax)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
            .run(file.path, file.fileHash, file.language, file.mtimeMs, file.size, file.lineCount, file.pagerank, file.churnCount, file.lastChanged, txId);
    }
    insertSymbolVersions(symbols, txId) {
        const insSym = this.db.prepare(`INSERT INTO tx_symbols
       (id, path, name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, exported, pagerank, xmin, xmax)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
        const insFts = this.db.prepare(`INSERT INTO symbols_fts (symbol_id, path, name, leaf_name, signature, doc)
       VALUES (?, ?, ?, ?, ?, ?)`);
        const insTri = this.db.prepare(`INSERT INTO symbols_trigram_fts (symbol_id, name, leaf_name)
       VALUES (?, ?, ?)`);
        for (const s of symbols) {
            insSym.run(s.id, s.path, s.name, s.leafName, s.kind, s.lineStart, s.lineEnd, s.signature, s.doc, s.bodyHash, s.exported ? 1 : 0, s.pagerank, txId);
            insFts.run(s.id, s.path, s.name, s.leafName, s.signature, s.doc);
            insTri.run(s.id, s.name, s.leafName);
        }
    }
    insertEdgeVersions(edges, txId) {
        const ins = this.db.prepare(`INSERT OR IGNORE INTO tx_edges
       (id, type, from_id, to_id, from_path, to_path, confidence, data, xmin, xmax)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
        for (const e of edges) {
            ins.run(e.id, e.type, e.fromId, e.toId, e.fromPath, e.toPath, e.confidence, e.data ? JSON.stringify(e.data) : null, txId);
        }
    }
    updatePageRanks(fileRanks, symbolRanks) {
        const updFile = this.db.prepare("UPDATE tx_files SET pagerank = ? WHERE path = ? AND xmax IS NULL");
        for (const [path, score] of fileRanks)
            updFile.run(score, path);
        const updSym = this.db.prepare("UPDATE tx_symbols SET pagerank = ? WHERE id = ? AND xmax IS NULL");
        for (const [id, score] of symbolRanks)
            updSym.run(score, id);
    }
    updateFileChurn(churn) {
        const upd = this.db.prepare("UPDATE tx_files SET churn_count = ?, last_changed = ? WHERE path = ? AND xmax IS NULL");
        for (const [path, info] of churn) {
            upd.run(info.changeCount, info.lastChanged, path);
        }
    }
    // ─── MVCC Structural Delta Engine ─────────────────────────────────
    /**
     * Compute the exact structural diff between two MVCC snapshots (`sinceTx -> toTx`).
     * Distinguishes `modified` (bodyHash changed -> must re-read) from `moved`
     * (same bodyHash, shifted lines -> skip re-read!).
     */
    computeDiff(sinceTx, toTx, pathPrefix) {
        const head = this.getHeadTx();
        const targetTx = toTx ?? head;
        if (sinceTx < 0 || targetTx < sinceTx || targetTx > head) {
            throw new Error(`Invalid MVCC diff range: sinceTx=${sinceTx}, toTx=${targetTx}, head=${head}`);
        }
        if (sinceTx === targetTx) {
            return {
                sinceTx,
                toTx: targetTx,
                files: [],
                symbols: [],
                notes: [],
                summary: { filesChanged: 0, added: 0, modified: 0, moved: 0, deleted: 0 },
            };
        }
        // Find only paths touched between sinceTx and targetTx (O(changed files))
        const touchedConds = ["((xmin > ? AND xmin <= ?) OR (xmax IS NOT NULL AND xmax > ? AND xmax <= ?))"];
        const touchedParams = [sinceTx, targetTx, sinceTx, targetTx];
        if (pathPrefix) {
            const pb = pathBoundaryClause("path", pathPrefix);
            touchedConds.push(pb.sql);
            touchedParams.push(pb.exact, pb.start, pb.end);
        }
        const touchedPaths = this.db
            .prepare(`SELECT DISTINCT path FROM tx_files WHERE ${touchedConds.join(" AND ")} ORDER BY path ASC`)
            .all(...touchedParams).map((r) => r.path);
        const fileDeltas = [];
        const symbolDeltas = [];
        for (const p of touchedPaths) {
            const oldFile = sinceTx === 0 ? null : this.getFile(p, sinceTx);
            const newFile = this.getFile(p, targetTx);
            if (!oldFile && !newFile)
                continue;
            if (oldFile && newFile && oldFile.fileHash === newFile.fileHash)
                continue;
            if (!oldFile && newFile) {
                fileDeltas.push({ path: p, status: "added", newHash: newFile.fileHash });
            }
            else if (oldFile && !newFile) {
                fileDeltas.push({ path: p, status: "deleted", oldHash: oldFile.fileHash });
            }
            else if (oldFile && newFile) {
                fileDeltas.push({ path: p, status: "modified", oldHash: oldFile.fileHash, newHash: newFile.fileHash });
            }
            const oldSyms = sinceTx === 0 ? [] : this.getSymbols({ asOfTx: sinceTx, path: p });
            const newSyms = this.getSymbols({ asOfTx: targetTx, path: p });
            const oldById = new Map(oldSyms.map((s) => [s.id, s]));
            const newById = new Map(newSyms.map((s) => [s.id, s]));
            for (const [id, newSym] of newById) {
                const oldSym = oldById.get(id);
                if (!oldSym) {
                    symbolDeltas.push({
                        id,
                        path: p,
                        name: newSym.name,
                        kind: newSym.kind,
                        status: "added",
                        newSpan: [newSym.lineStart, newSym.lineEnd],
                        newBodyHash: newSym.bodyHash,
                    });
                }
                else if (oldSym.bodyHash !== newSym.bodyHash) {
                    symbolDeltas.push({
                        id,
                        path: p,
                        name: newSym.name,
                        kind: newSym.kind,
                        status: "modified",
                        oldSpan: [oldSym.lineStart, oldSym.lineEnd],
                        newSpan: [newSym.lineStart, newSym.lineEnd],
                        oldBodyHash: oldSym.bodyHash,
                        newBodyHash: newSym.bodyHash,
                    });
                }
                else if (oldSym.lineStart !== newSym.lineStart || oldSym.lineEnd !== newSym.lineEnd) {
                    symbolDeltas.push({
                        id,
                        path: p,
                        name: newSym.name,
                        kind: newSym.kind,
                        status: "moved",
                        oldSpan: [oldSym.lineStart, oldSym.lineEnd],
                        newSpan: [newSym.lineStart, newSym.lineEnd],
                        oldBodyHash: oldSym.bodyHash,
                        newBodyHash: newSym.bodyHash,
                    });
                }
            }
            for (const [id, oldSym] of oldById) {
                if (!newById.has(id)) {
                    symbolDeltas.push({
                        id,
                        path: p,
                        name: oldSym.name,
                        kind: oldSym.kind,
                        status: "deleted",
                        oldSpan: [oldSym.lineStart, oldSym.lineEnd],
                        oldBodyHash: oldSym.bodyHash,
                    });
                }
            }
        }
        // Check pinned notes whose freshness flipped between sinceTx and targetTx
        const noteDeltas = [];
        if (fileDeltas.length > 0) {
            const changedPaths = new Set(fileDeltas.map((f) => f.path));
            const allNotes = this.listRawNotes();
            for (const note of allNotes) {
                if (!changedPaths.has(note.targetPath))
                    continue;
                const oldState = sinceTx === 0 ? "deleted" : this.resolveNote(note, sinceTx).freshness;
                const newState = this.resolveNote(note, targetTx).freshness;
                if (oldState === "fresh" && newState !== "fresh") {
                    noteDeltas.push({
                        noteId: note.noteId,
                        targetId: note.targetId,
                        targetPath: note.targetPath,
                        content: note.content,
                        status: "staled",
                        atTx: targetTx,
                    });
                }
                else if (oldState !== "fresh" && newState === "fresh") {
                    noteDeltas.push({
                        noteId: note.noteId,
                        targetId: note.targetId,
                        targetPath: note.targetPath,
                        content: note.content,
                        status: "restored",
                        atTx: targetTx,
                    });
                }
            }
        }
        let added = 0;
        let modified = 0;
        let moved = 0;
        let deleted = 0;
        for (const s of symbolDeltas) {
            if (s.status === "added")
                added++;
            else if (s.status === "modified")
                modified++;
            else if (s.status === "moved")
                moved++;
            else if (s.status === "deleted")
                deleted++;
        }
        return {
            sinceTx,
            toTx: targetTx,
            files: fileDeltas,
            symbols: symbolDeltas,
            notes: noteDeltas,
            summary: {
                filesChanged: fileDeltas.length,
                added,
                modified,
                moved,
                deleted,
            },
        };
    }
    // ─── Content-Addressed Memory Notes ───────────────────────────────
    pinNote(input) {
        const note = {
            noteId: `note:${randomUUID().slice(0, 8)}`,
            targetId: input.targetId,
            targetPath: input.targetPath,
            targetBodyHash: input.targetBodyHash,
            targetFileHash: input.targetFileHash,
            content: input.content.trim(),
            status: input.status ?? "verified",
            createdTx: input.createdTx,
            author: input.author ?? "agent",
            createdAt: new Date().toISOString(),
        };
        this.db
            .prepare(`INSERT INTO memory_notes
         (note_id, target_id, target_path, target_body_hash, target_file_hash, content, status, created_tx, author, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(note.noteId, note.targetId, note.targetPath, note.targetBodyHash, note.targetFileHash, note.content, note.status, note.createdTx, note.author, note.createdAt);
        return note;
    }
    listRawNotes(opts = {}) {
        const conds = [];
        const params = [];
        if (opts.targetId) {
            conds.push("target_id = ?");
            params.push(opts.targetId);
        }
        if (opts.pathPrefix) {
            const pb = pathBoundaryClause("target_path", opts.pathPrefix);
            conds.push(pb.sql);
            params.push(pb.exact, pb.start, pb.end);
        }
        const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
        const rows = this.db
            .prepare(`SELECT * FROM memory_notes ${where} ORDER BY created_tx DESC, created_at DESC`)
            .all(...params);
        return rows.map(mapNote);
    }
    resolveNote(note, asOfTx) {
        if (note.targetId.startsWith("symbol:")) {
            const sym = this.getSymbolById(note.targetId, asOfTx);
            if (!sym)
                return { ...note, freshness: "deleted" };
            if (!note.targetBodyHash || sym.bodyHash === note.targetBodyHash) {
                return { ...note, freshness: "fresh" };
            }
            return { ...note, freshness: "stale", staleSinceTx: sym.xmin };
        }
        const file = this.getFile(note.targetPath, asOfTx);
        if (!file)
            return { ...note, freshness: "deleted" };
        if (!note.targetFileHash || file.fileHash === note.targetFileHash) {
            return { ...note, freshness: "fresh" };
        }
        return { ...note, freshness: "stale", staleSinceTx: file.xmin };
    }
    listResolvedNotes(opts = {}) {
        return this.listRawNotes(opts).map((n) => this.resolveNote(n, opts.asOfTx));
    }
    // ─── Sessions & Read Ledger ───────────────────────────────────────
    touchSession(sessionId, lastSeenTx, contextEpoch = "default") {
        const now = new Date().toISOString();
        this.db
            .prepare(`INSERT INTO sessions (session_id, last_seen_tx, context_epoch, active, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_seen_tx = excluded.last_seen_tx,
           context_epoch = excluded.context_epoch,
           active = 1,
           updated_at = excluded.updated_at`)
            .run(sessionId, lastSeenTx, contextEpoch, now);
        return { sessionId, lastSeenTx, contextEpoch, active: true, updatedAt: now };
    }
    closeSession(sessionId) {
        this.db.prepare("UPDATE sessions SET active = 0, updated_at = ? WHERE session_id = ?").run(new Date().toISOString(), sessionId);
    }
    getSession(sessionId) {
        const r = this.db
            .prepare("SELECT session_id, last_seen_tx, context_epoch, active, updated_at FROM sessions WHERE session_id = ?")
            .get(sessionId);
        if (!r)
            return null;
        return {
            sessionId: r.session_id,
            lastSeenTx: r.last_seen_tx,
            contextEpoch: r.context_epoch,
            active: r.active === 1,
            updatedAt: r.updated_at,
        };
    }
    listSessions(activeOnly = false) {
        const sql = activeOnly
            ? "SELECT session_id, last_seen_tx, context_epoch, active, updated_at FROM sessions WHERE active = 1 ORDER BY updated_at DESC"
            : "SELECT session_id, last_seen_tx, context_epoch, active, updated_at FROM sessions ORDER BY updated_at DESC";
        return this.db.prepare(sql).all().map((r) => ({
            sessionId: r.session_id,
            lastSeenTx: r.last_seen_tx,
            contextEpoch: r.context_epoch,
            active: r.active === 1,
            updatedAt: r.updated_at,
        }));
    }
    recordRead(entry) {
        const now = new Date().toISOString();
        this.db
            .prepare(`INSERT INTO read_ledger (session_id, path, line_start, line_end, tx_id, body_hash, read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, path, line_start, line_end) DO UPDATE SET
           tx_id = excluded.tx_id,
           body_hash = excluded.body_hash,
           read_at = excluded.read_at`)
            .run(entry.sessionId, entry.path, entry.lineStart, entry.lineEnd, entry.txId, entry.bodyHash, now);
    }
    getReadLedger(sessionId) {
        return this.db
            .prepare("SELECT session_id, path, line_start, line_end, tx_id, body_hash, read_at FROM read_ledger WHERE session_id = ?")
            .all(sessionId).map((r) => ({
            sessionId: r.session_id,
            path: r.path,
            lineStart: r.line_start,
            lineEnd: r.line_end,
            txId: r.tx_id,
            bodyHash: r.body_hash,
            readAt: r.read_at,
        }));
    }
    clearReadLedger(sessionId, path) {
        if (path) {
            this.db.prepare("DELETE FROM read_ledger WHERE session_id = ? AND path = ?").run(sessionId, path);
            this.db
                .prepare("DELETE FROM investigate_ledger WHERE session_id = ? AND (target_id = ? OR target_id LIKE ?)")
                .run(sessionId, `file:${path}`, `symbol:${path}:%`);
        }
        else {
            this.db.prepare("DELETE FROM read_ledger WHERE session_id = ?").run(sessionId);
            this.db.prepare("DELETE FROM investigate_ledger WHERE session_id = ?").run(sessionId);
        }
    }
    getInvestigateMeta(sessionId, targetId, intent) {
        const r = this.db
            .prepare("SELECT metadata_hash, tx_id, delivered_at FROM investigate_ledger WHERE session_id = ? AND target_id = ? AND intent = ?")
            .get(sessionId, targetId, intent);
        return r ? { metadataHash: r.metadata_hash, txId: r.tx_id, deliveredAt: r.delivered_at } : null;
    }
    recordInvestigateMeta(sessionId, targetId, intent, metadataHash, txId) {
        const now = new Date().toISOString();
        this.db
            .prepare(`INSERT INTO investigate_ledger (session_id, target_id, intent, metadata_hash, tx_id, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, target_id, intent) DO UPDATE SET
           metadata_hash = excluded.metadata_hash,
           tx_id = excluded.tx_id,
           delivered_at = excluded.delivered_at`)
            .run(sessionId, targetId, intent, metadataHash, txId, now);
    }
    ensureSession(sessionId, txId) {
        const now = new Date().toISOString();
        this.db
            .prepare(`INSERT OR IGNORE INTO sessions (session_id, last_seen_tx, context_epoch, active, updated_at)
         VALUES (?, ?, 'default', 1, ?)`)
            .run(sessionId, txId, now);
    }
    // ─── External Observation Archive & Context Manager (v2.5) ────────
    insertObservation(input) {
        return this.runAtomic(() => {
            this.ensureSession(input.sessionId, input.txId);
            const seqRow = this.db
                .prepare("SELECT MAX(seq) AS max_seq FROM observations WHERE session_id = ?")
                .get(input.sessionId);
            const seq = (seqRow.max_seq ?? 0) + 1;
            const obsId = `obs-${String(seq).padStart(4, "0")}`;
            const now = new Date().toISOString();
            const summaryText = input.summaryText.replaceAll(OBS_ID_PLACEHOLDER, obsId);
            const summaryJson = {
                ...input.summaryJson,
                archiveRef: input.summaryJson.archiveRef.replaceAll(OBS_ID_PLACEHOLDER, obsId),
                failureGroups: input.summaryJson.failureGroups.map((g) => ({
                    ...g,
                    sample: g.sample.replaceAll(OBS_ID_PLACEHOLDER, obsId),
                })),
            };
            const rawBytes = Buffer.byteLength(input.rawText, "utf-8");
            const summaryBytes = Buffer.byteLength(summaryText, "utf-8");
            const command = input.command ?? null;
            this.db
                .prepare(`INSERT INTO observations (
             session_id, obs_id, seq, tx_id, kind, command,
             raw_text, raw_bytes, summary_text, summary_json, summary_bytes, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(input.sessionId, obsId, seq, input.txId, input.kind, command, input.rawText, rawBytes, summaryText, JSON.stringify(summaryJson), summaryBytes, now);
            return {
                obsId,
                sessionId: input.sessionId,
                seq,
                txId: input.txId,
                kind: input.kind,
                command,
                rawText: input.rawText,
                rawBytes,
                summaryText,
                summaryJson,
                summaryBytes,
                createdAt: now,
            };
        });
    }
    getObservation(sessionId, obsId) {
        const r = this.db
            .prepare(`SELECT session_id, obs_id, seq, tx_id, kind, command,
                raw_text, raw_bytes, summary_text, summary_json, summary_bytes, created_at
         FROM observations WHERE session_id = ? AND obs_id = ?`)
            .get(sessionId, obsId);
        if (!r)
            return null;
        return {
            obsId: r.obs_id,
            sessionId: r.session_id,
            seq: r.seq,
            txId: r.tx_id,
            kind: r.kind,
            command: r.command,
            rawText: r.raw_text,
            rawBytes: r.raw_bytes,
            summaryText: r.summary_text,
            summaryJson: JSON.parse(r.summary_json),
            summaryBytes: r.summary_bytes,
            createdAt: r.created_at,
        };
    }
    getObservationSlice(sessionId, obsId, lineStart = 1, maxLines = 200, grep) {
        const rec = this.getObservation(sessionId, obsId);
        if (!rec)
            return null;
        let allLines = rec.rawText.split(/\r?\n/);
        if (grep) {
            const needle = grep.toLowerCase();
            allLines = allLines
                .map((line, i) => `${i + 1}: ${line}`)
                .filter((line) => line.toLowerCase().includes(needle));
        }
        const totalLines = allLines.length;
        const start = Math.max(1, Math.min(totalLines === 0 ? 1 : totalLines, lineStart));
        const count = Math.max(1, maxLines);
        const end = totalLines === 0 ? 0 : Math.min(totalLines, start + count - 1);
        const slice = totalLines === 0 ? [] : allLines.slice(start - 1, end);
        const text = grep ? slice.join("\n") : slice.map((l, i) => `${start + i}: ${l}`).join("\n");
        return {
            obsId: rec.obsId,
            sessionId: rec.sessionId,
            kind: rec.kind,
            command: rec.command,
            txId: rec.txId,
            rawBytes: rec.rawBytes,
            summaryBytes: rec.summaryBytes,
            totalLines,
            lineStart: totalLines === 0 ? 0 : start,
            lineEnd: end,
            text,
            hasMore: end < totalLines,
        };
    }
    listObservations(sessionId, limit = 50) {
        const rows = this.db
            .prepare(`SELECT session_id, obs_id, seq, tx_id, kind, command,
                raw_bytes, summary_text, summary_json, summary_bytes, created_at
         FROM observations
         WHERE session_id = ?
         ORDER BY seq DESC
         LIMIT ?`)
            .all(sessionId, Math.max(1, limit));
        return rows.reverse().map((r) => ({
            obsId: r.obs_id,
            sessionId: r.session_id,
            seq: r.seq,
            txId: r.tx_id,
            kind: r.kind,
            command: r.command,
            rawBytes: r.raw_bytes,
            summaryText: r.summary_text,
            summaryJson: JSON.parse(r.summary_json),
            summaryBytes: r.summary_bytes,
            createdAt: r.created_at,
        }));
    }
    getContextState(sessionId) {
        const r = this.db
            .prepare(`SELECT session_id, task_prompt, system_rules, atlas_snapshot,
                checkpoint_text, checkpoint_turn, checkpoint_tx, turn_count,
                l1_budget, l2_budget, l3_budget, updated_at
         FROM context_state WHERE session_id = ?`)
            .get(sessionId);
        if (!r)
            return null;
        return {
            sessionId: r.session_id,
            taskPrompt: r.task_prompt,
            systemRules: r.system_rules,
            atlasSnapshot: r.atlas_snapshot,
            checkpointText: r.checkpoint_text,
            checkpointTurn: r.checkpoint_turn,
            checkpointTx: r.checkpoint_tx,
            turnCount: r.turn_count,
            l1Budget: r.l1_budget,
            l2Budget: r.l2_budget,
            l3Budget: r.l3_budget,
            updatedAt: r.updated_at,
        };
    }
    upsertContextState(input) {
        const now = new Date().toISOString();
        this.ensureSession(input.sessionId, input.checkpointTx);
        this.db
            .prepare(`INSERT INTO context_state (
           session_id, task_prompt, system_rules, atlas_snapshot,
           checkpoint_text, checkpoint_turn, checkpoint_tx, turn_count,
           l1_budget, l2_budget, l3_budget, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           task_prompt = excluded.task_prompt,
           system_rules = excluded.system_rules,
           atlas_snapshot = excluded.atlas_snapshot,
           checkpoint_text = excluded.checkpoint_text,
           checkpoint_turn = excluded.checkpoint_turn,
           checkpoint_tx = excluded.checkpoint_tx,
           turn_count = excluded.turn_count,
           l1_budget = excluded.l1_budget,
           l2_budget = excluded.l2_budget,
           l3_budget = excluded.l3_budget,
           updated_at = excluded.updated_at`)
            .run(input.sessionId, input.taskPrompt, input.systemRules, input.atlasSnapshot, input.checkpointText, input.checkpointTurn, input.checkpointTx, input.turnCount, input.l1Budget, input.l2Budget, input.l3Budget, now);
        return { ...input, updatedAt: now };
    }
    updateContextCheckpoint(sessionId, checkpointText, checkpointTurn, checkpointTx) {
        const now = new Date().toISOString();
        this.db
            .prepare(`UPDATE context_state
         SET checkpoint_text = ?, checkpoint_turn = ?, checkpoint_tx = ?, updated_at = ?
         WHERE session_id = ?`)
            .run(checkpointText, checkpointTurn, checkpointTx, now, sessionId);
    }
    incrementContextTurn(sessionId) {
        const now = new Date().toISOString();
        this.db
            .prepare("UPDATE context_state SET turn_count = turn_count + 1, updated_at = ? WHERE session_id = ?")
            .run(now, sessionId);
        const row = this.db
            .prepare("SELECT turn_count FROM context_state WHERE session_id = ?")
            .get(sessionId);
        return row?.turn_count ?? 0;
    }
    insertContextEntry(input) {
        this.ensureSession(input.sessionId, input.createdTx);
        const now = new Date().toISOString();
        const status = input.status ?? "active";
        const info = this.db
            .prepare(`INSERT INTO context_entries (
           session_id, kind, content, status, created_turn, updated_turn, created_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(input.sessionId, input.kind, input.content, status, input.createdTurn, input.createdTurn, input.createdTx, now);
        return {
            entryId: Number(info.lastInsertRowid),
            sessionId: input.sessionId,
            kind: input.kind,
            content: input.content,
            status,
            createdTurn: input.createdTurn,
            updatedTurn: input.createdTurn,
            createdTx: input.createdTx,
            createdAt: now,
        };
    }
    updateContextEntryStatus(sessionId, entryId, status, updatedTurn) {
        const res = this.db
            .prepare("UPDATE context_entries SET status = ?, updated_turn = ? WHERE session_id = ? AND entry_id = ?")
            .run(status, updatedTurn, sessionId, entryId);
        if (res.changes === 0)
            return null;
        const r = this.db
            .prepare(`SELECT entry_id, session_id, kind, content, status, created_turn, updated_turn, created_tx, created_at
         FROM context_entries WHERE session_id = ? AND entry_id = ?`)
            .get(sessionId, entryId);
        return {
            entryId: r.entry_id,
            sessionId: r.session_id,
            kind: r.kind,
            content: r.content,
            status: r.status,
            createdTurn: r.created_turn,
            updatedTurn: r.updated_turn,
            createdTx: r.created_tx,
            createdAt: r.created_at,
        };
    }
    listContextEntries(sessionId, opts = {}) {
        const clauses = ["session_id = ?"];
        const params = [sessionId];
        if (opts.kind) {
            clauses.push("kind = ?");
            params.push(opts.kind);
        }
        if (opts.status) {
            clauses.push("status = ?");
            params.push(opts.status);
        }
        const rows = this.db
            .prepare(`SELECT entry_id, session_id, kind, content, status, created_turn, updated_turn, created_tx, created_at
         FROM context_entries
         WHERE ${clauses.join(" AND ")}
         ORDER BY entry_id ASC`)
            .all(...params);
        return rows.map((r) => ({
            entryId: r.entry_id,
            sessionId: r.session_id,
            kind: r.kind,
            content: r.content,
            status: r.status,
            createdTurn: r.created_turn,
            updatedTurn: r.updated_turn,
            createdTx: r.created_tx,
            createdAt: r.created_at,
        }));
    }
    upsertWorkingSetItem(input) {
        this.ensureSession(input.sessionId, input.addedTx);
        const now = new Date().toISOString();
        this.db
            .prepare(`INSERT INTO working_set (
           session_id, target, path, symbol_id, line_start, line_end, content_hash,
           pinned, state, added_turn, last_used_turn, evicted_turn, evicted_tx, added_tx, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, target) DO UPDATE SET
           path = excluded.path,
           symbol_id = excluded.symbol_id,
           line_start = excluded.line_start,
           line_end = excluded.line_end,
           content_hash = excluded.content_hash,
           pinned = excluded.pinned,
           state = excluded.state,
           added_turn = excluded.added_turn,
           last_used_turn = excluded.last_used_turn,
           evicted_turn = excluded.evicted_turn,
           evicted_tx = excluded.evicted_tx,
           added_tx = excluded.added_tx,
           updated_at = excluded.updated_at`)
            .run(input.sessionId, input.target, input.path, input.symbolId, input.lineStart, input.lineEnd, input.contentHash, input.pinned ? 1 : 0, input.state, input.addedTurn, input.lastUsedTurn, input.evictedTurn, input.evictedTx, input.addedTx, now);
        return { ...input, updatedAt: now };
    }
    getWorkingSetItem(sessionId, target) {
        const r = this.db
            .prepare(`SELECT session_id, target, path, symbol_id, line_start, line_end, content_hash,
                pinned, state, added_turn, last_used_turn, evicted_turn, evicted_tx, added_tx, updated_at
         FROM working_set WHERE session_id = ? AND target = ?`)
            .get(sessionId, target);
        if (!r)
            return null;
        return {
            sessionId: r.session_id,
            target: r.target,
            path: r.path,
            symbolId: r.symbol_id,
            lineStart: r.line_start,
            lineEnd: r.line_end,
            contentHash: r.content_hash,
            pinned: r.pinned === 1,
            state: r.state,
            addedTurn: r.added_turn,
            lastUsedTurn: r.last_used_turn,
            evictedTurn: r.evicted_turn,
            evictedTx: r.evicted_tx,
            addedTx: r.added_tx,
            updatedAt: r.updated_at,
        };
    }
    listWorkingSet(sessionId, state) {
        const sql = state
            ? `SELECT session_id, target, path, symbol_id, line_start, line_end, content_hash,
                pinned, state, added_turn, last_used_turn, evicted_turn, evicted_tx, added_tx, updated_at
         FROM working_set WHERE session_id = ? AND state = ?
         ORDER BY pinned DESC, last_used_turn DESC, target ASC`
            : `SELECT session_id, target, path, symbol_id, line_start, line_end, content_hash,
                pinned, state, added_turn, last_used_turn, evicted_turn, evicted_tx, added_tx, updated_at
         FROM working_set WHERE session_id = ?
         ORDER BY pinned DESC, last_used_turn DESC, target ASC`;
        const rows = (state ? this.db.prepare(sql).all(sessionId, state) : this.db.prepare(sql).all(sessionId));
        return rows.map((r) => ({
            sessionId: r.session_id,
            target: r.target,
            path: r.path,
            symbolId: r.symbol_id,
            lineStart: r.line_start,
            lineEnd: r.line_end,
            contentHash: r.content_hash,
            pinned: r.pinned === 1,
            state: r.state,
            addedTurn: r.added_turn,
            lastUsedTurn: r.last_used_turn,
            evictedTurn: r.evicted_turn,
            evictedTx: r.evicted_tx,
            addedTx: r.added_tx,
            updatedAt: r.updated_at,
        }));
    }
    markWorkingSetEvicted(sessionId, target, evictedTurn, evictedTx) {
        const now = new Date().toISOString();
        const res = this.db
            .prepare(`UPDATE working_set
         SET state = 'evicted', pinned = 0, evicted_turn = ?, evicted_tx = ?, updated_at = ?
         WHERE session_id = ? AND target = ?`)
            .run(evictedTurn, evictedTx, now, sessionId, target);
        return res.changes > 0;
    }
    removeWorkingSetItem(sessionId, target) {
        return this.db.prepare("DELETE FROM working_set WHERE session_id = ? AND target = ?").run(sessionId, target).changes > 0;
    }
    getProxyRewrite(sessionId, rewriteKey) {
        const r = this.db
            .prepare(`SELECT session_id, rewrite_key, rewritten_text, obs_id, raw_bytes, rewritten_bytes, created_at
         FROM proxy_rewrites WHERE session_id = ? AND rewrite_key = ?`)
            .get(sessionId, rewriteKey);
        if (!r)
            return null;
        return {
            sessionId: r.session_id,
            rewriteKey: r.rewrite_key,
            rewrittenText: r.rewritten_text,
            obsId: r.obs_id,
            rawBytes: r.raw_bytes,
            rewrittenBytes: r.rewritten_bytes,
            createdAt: r.created_at,
        };
    }
    putProxyRewrite(record) {
        this.ensureSession(record.sessionId, this.getHeadTx());
        const now = new Date().toISOString();
        this.db
            .prepare(`INSERT INTO proxy_rewrites (
           session_id, rewrite_key, rewritten_text, obs_id, raw_bytes, rewritten_bytes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, rewrite_key) DO UPDATE SET
           rewritten_text = excluded.rewritten_text,
           obs_id = excluded.obs_id,
           raw_bytes = excluded.raw_bytes,
           rewritten_bytes = excluded.rewritten_bytes,
           created_at = excluded.created_at`)
            .run(record.sessionId, record.rewriteKey, record.rewrittenText, record.obsId, record.rawBytes, record.rewrittenBytes, now);
        return { ...record, createdAt: now };
    }
    // ─── Materialized View Cache ──────────────────────────────────────
    getCachedView(cacheKey, txId) {
        const row = this.db
            .prepare("SELECT payload FROM view_cache WHERE cache_key = ? AND tx_id = ?")
            .get(cacheKey, txId);
        return row ? JSON.parse(row.payload) : null;
    }
    putCachedView(cacheKey, txId, payload) {
        this.db
            .prepare(`INSERT INTO view_cache (cache_key, tx_id, payload, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           tx_id = excluded.tx_id,
           payload = excluded.payload,
           created_at = excluded.created_at`)
            .run(cacheKey, txId, JSON.stringify(payload), new Date().toISOString());
    }
    // ─── Horizon-Safe Garbage Collection (xmin-horizon) ──────────────
    /**
     * Prune historical dead MVCC rows older than `horizonTx` while preserving:
     * - the last `keepLastTx` transactions, AND
     * - every active session's `last_seen_tx` floor so active sessions keep their delta baseline.
     */
    gc(keepLastTx = 100) {
        return this.runAtomic(() => {
            const head = this.getHeadTx();
            const floorRow = this.db
                .prepare("SELECT MIN(last_seen_tx) AS floor_tx FROM sessions WHERE active = 1")
                .get();
            const activeSessionFloorTx = floorRow.floor_tx;
            let horizonTx = Math.max(0, head - keepLastTx);
            if (activeSessionFloorTx !== null) {
                horizonTx = Math.min(horizonTx, Math.max(0, activeSessionFloorTx - 1));
            }
            if (horizonTx <= 0) {
                return {
                    horizonTx: 0,
                    activeSessionFloorTx,
                    prunedFiles: 0,
                    prunedSymbols: 0,
                    prunedEdges: 0,
                    prunedCasFiles: 0,
                    prunedCacheEntries: 0,
                };
            }
            const prunedFiles = this.db
                .prepare("DELETE FROM tx_files WHERE xmax IS NOT NULL AND xmax <= ?")
                .run(horizonTx).changes;
            const prunedSymbols = this.db
                .prepare("DELETE FROM tx_symbols WHERE xmax IS NOT NULL AND xmax <= ?")
                .run(horizonTx).changes;
            const prunedEdges = this.db
                .prepare("DELETE FROM tx_edges WHERE xmax IS NOT NULL AND xmax <= ?")
                .run(horizonTx).changes;
            const prunedCasFiles = this.db
                .prepare(`DELETE FROM cas_files
           WHERE file_hash NOT IN (SELECT DISTINCT file_hash FROM tx_files)
             AND file_hash NOT IN (SELECT DISTINCT target_file_hash FROM memory_notes WHERE target_file_hash IS NOT NULL)`)
                .run().changes;
            const prunedCacheEntries = this.db.prepare("DELETE FROM view_cache WHERE tx_id < ?").run(head).changes;
            return {
                horizonTx,
                activeSessionFloorTx,
                prunedFiles,
                prunedSymbols,
                prunedEdges,
                prunedCasFiles,
                prunedCacheEntries,
            };
        });
    }
}
//# sourceMappingURL=mvcc.js.map