/**
 * MVCC SyncEngine — Fast `mtime+size` change detection + CAS deduplication +
 * atomic incremental MVCC commits (`BEGIN IMMEDIATE`).
 *
 * Key properties:
 * - Unchanged files skip disk reads & SHA-256 via `(mtimeMs, size)` fast-path.
 * - Previously seen file contents (branch switches, rollbacks, worktrees) hit CAS
 *   with 0ms Tree-sitter re-parsing.
 * - Editing 1 file creates a single atomic MVCC delta transaction (~5-15ms),
 *   re-linking both the edited file and any files whose outgoing edges pointed into it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import ignore from "ignore";
import { getLanguageConfig, getSupportedExtensions } from "../indexer/languages.js";
import { computeCasKey, parseFileContent, PARSER_VERSION } from "../indexer/parser.js";
import { ImportResolver } from "../indexer/import-resolver.js";
import { BINDER_VERSION, isTestPath, languageFamilyForPath, materializeFileSymbols, resolveEdgesForFiles, } from "../indexer/call-binder.js";
import { analyzeGitHistory, getGitHead } from "../indexer/git-intel.js";
import { computeLivePageRanks } from "../indexer/pagerank.js";
/** Combined parser + call-binder generation stored in `engine_meta` to auto-invalidate stale workspaces on upgrade. */
export const INDEX_GENERATION = `${PARSER_VERSION}:${BINDER_VERSION}`;
class LazySqliteSymbolLookup {
    store;
    byPathCache = new Map();
    byNameCache = new Map();
    byMethodCache = new Map();
    byClassCache = new Map();
    stmtPath;
    stmtName;
    stmtMethod;
    stmtClass;
    constructor(store) {
        this.store = store;
        this.stmtPath = store.db.prepare("SELECT id, path, name, leaf_name, kind FROM tx_symbols WHERE path = ? AND xmax IS NULL");
        this.stmtName = store.db.prepare("SELECT id, path, name, leaf_name, kind FROM tx_symbols WHERE name = ? AND xmax IS NULL LIMIT 24");
        this.stmtMethod = store.db.prepare("SELECT id, path, name, leaf_name, kind FROM tx_symbols WHERE leaf_name = ? AND kind = 'method' AND xmax IS NULL LIMIT 24");
        this.stmtClass = store.db.prepare("SELECT id, path, name, leaf_name, kind FROM tx_symbols WHERE leaf_name = ? AND kind IN ('class', 'interface', 'struct') AND xmax IS NULL LIMIT 24");
    }
    mapRow(r) {
        return { id: r.id, path: r.path, name: r.name, leafName: r.leaf_name, kind: r.kind };
    }
    getByPath(path) {
        let hit = this.byPathCache.get(path);
        if (!hit) {
            const rows = this.stmtPath.all(path);
            hit = rows.map((r) => this.mapRow(r));
            this.byPathCache.set(path, hit);
        }
        return hit;
    }
    pickUnique(rows, langFam, excludeTests) {
        let match = null;
        for (const r of rows) {
            if (languageFamilyForPath(r.path) !== langFam)
                continue;
            if (excludeTests && isTestPath(r.path))
                continue;
            if (match)
                return null; // ambiguous within language family
            match = this.mapRow(r);
        }
        return match;
    }
    findUniqueByName(langFam, name, excludeTests = false) {
        const k = `${langFam}:${excludeTests ? "p" : "a"}:${name}`;
        if (this.byNameCache.has(k))
            return this.byNameCache.get(k);
        const rows = this.stmtName.all(name);
        const hit = this.pickUnique(rows, langFam, excludeTests);
        this.byNameCache.set(k, hit);
        return hit;
    }
    findUniqueMethodByLeaf(langFam, leaf, excludeTests = false) {
        const k = `${langFam}:${excludeTests ? "p" : "a"}:${leaf}`;
        if (this.byMethodCache.has(k))
            return this.byMethodCache.get(k);
        const rows = this.stmtMethod.all(leaf);
        const hit = this.pickUnique(rows, langFam, excludeTests);
        this.byMethodCache.set(k, hit);
        return hit;
    }
    findUniqueClassByName(langFam, leaf, excludeTests = false) {
        const k = `${langFam}:${excludeTests ? "p" : "a"}:${leaf}`;
        if (this.byClassCache.has(k))
            return this.byClassCache.get(k);
        const rows = this.stmtClass.all(leaf);
        const hit = this.pickUnique(rows, langFam, excludeTests);
        this.byClassCache.set(k, hit);
        return hit;
    }
}
const ALWAYS_IGNORED = [
    "node_modules",
    ".git",
    ".codemesh",
    "dist",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    "target",
    ".next",
    ".cache",
    ".pytest_cache",
];
export class SyncEngine {
    store;
    projectRoot;
    supportedExts;
    constructor(store, projectRoot) {
        this.store = store;
        this.projectRoot = projectRoot;
        this.supportedExts = new Set(getSupportedExtensions());
    }
    /**
     * Synchronize the MVCC store with the current workspace on disk.
     * No-op (0 new transactions) when no files changed.
     */
    sync(options = {}) {
        const startMs = Date.now();
        const headBefore = this.store.getHeadTx();
        const isInitial = headBefore === 0;
        const storedGeneration = this.store.getMeta("index_generation");
        const needsUpgrade = !isInitial && storedGeneration !== INDEX_GENERATION;
        const forceRefresh = Boolean(options.force || needsUpgrade);
        // Step 1: Fast workspace walk (stat-only, zero file reads for untouched files)
        const ig = this.loadIgnoreRules();
        const diskMap = new Map();
        this.walkDirectory(this.projectRoot, ig, diskMap);
        // Step 2: Compare against live HEAD `tx_files`
        const liveFiles = this.store.getFiles();
        const liveByPath = new Map(liveFiles.map((f) => [f.path, f]));
        const addedEntries = [];
        const candidateModified = [];
        const deletedPaths = [];
        for (const [relPath, entry] of diskMap) {
            const prev = liveByPath.get(relPath);
            if (!prev) {
                addedEntries.push(entry);
            }
            else if (forceRefresh || prev.mtimeMs !== entry.mtimeMs || prev.size !== entry.size) {
                candidateModified.push(entry);
            }
        }
        for (const prev of liveFiles) {
            if (!diskMap.has(prev.path)) {
                deletedPaths.push(prev.path);
            }
        }
        // Step 3: Hash & parse (checking CAS before invoking Tree-sitter!)
        let casHits = 0;
        let casMisses = 0;
        const toCommit = [];
        const statOnlyUpdates = [];
        const processCandidate = (entry, isNew) => {
            const langConfig = getLanguageConfig(entry.relPath);
            if (!langConfig)
                return;
            let bytes;
            try {
                bytes = readFileSync(entry.absPath);
            }
            catch {
                return;
            }
            const fileHash = computeCasKey(langConfig.name, bytes);
            const prev = liveByPath.get(entry.relPath);
            if (!isNew && !forceRefresh && prev && prev.fileHash === fileHash && prev.language === langConfig.name) {
                // Content identical (e.g. `touch` or revert to identical bytes) -> refresh stat only
                statOnlyUpdates.push({ path: entry.relPath, mtimeMs: entry.mtimeMs, size: entry.size });
                return;
            }
            let facts = this.store.getCasFile(fileHash);
            if (facts && facts.language === langConfig.name) {
                casHits++;
            }
            else {
                facts = parseFileContent(entry.relPath, bytes, fileHash);
                if (!facts)
                    return;
                casMisses++;
            }
            toCommit.push({ entry, facts, isNew });
        };
        for (const e of addedEntries)
            processCandidate(e, true);
        for (const e of candidateModified)
            processCandidate(e, false);
        // Update stat-only metadata without creating a noisy MVCC transaction
        if (statOnlyUpdates.length > 0) {
            this.store.runAtomic(() => {
                const upd = this.store.db.prepare("UPDATE tx_files SET mtime_ms = ?, size = ? WHERE path = ? AND xmax IS NULL");
                for (const u of statOnlyUpdates)
                    upd.run(u.mtimeMs, u.size, u.path);
            });
        }
        if (toCommit.length === 0 && deletedPaths.length === 0) {
            if (storedGeneration !== INDEX_GENERATION) {
                this.store.setMeta("index_generation", INDEX_GENERATION);
            }
            return {
                txId: headBefore,
                changed: false,
                filesScanned: diskMap.size,
                filesAdded: 0,
                filesModified: 0,
                filesDeleted: 0,
                symbolsIndexed: 0,
                edgesCreated: 0,
                casHits,
                casMisses,
                durationMs: Date.now() - startMs,
            };
        }
        const filesAdded = toCommit.filter((c) => c.isNew).length;
        const filesModified = toCommit.length - filesAdded;
        const txKind = options.kind ?? (isInitial ? "full_index" : "incremental");
        const summary = needsUpgrade
            ? `upgrade(${INDEX_GENERATION}) +${filesAdded} ~${filesModified} -${deletedPaths.length} files`
            : `+${filesAdded} ~${filesModified} -${deletedPaths.length} files`;
        const gitHead = getGitHead(this.projectRoot);
        let symbolsIndexed = 0;
        let edgesCreated = 0;
        // Step 4: Atomic MVCC commit (`BEGIN IMMEDIATE`)
        const txId = this.store.runAtomic(() => {
            const newTx = this.store.createTransaction(txKind, summary, gitHead);
            // Persist newly parsed CAS facts first (FK target for tx_files)
            for (const item of toCommit) {
                this.store.putCasFile(item.facts);
            }
            // Materialize candidate symbols up front so we can distinguish body-only edits
            // (identical symbol ID set -> all incoming edges remain valid!) from structural
            // symbol additions/removals/renames (which require re-linking incoming dependents).
            const prepared = toCommit.map((item) => ({
                ...item,
                symbols: materializeFileSymbols(item.entry.relPath, item.facts),
            }));
            const structuralPaths = [...deletedPaths];
            const bodyOnlyPaths = [];
            if (isInitial || forceRefresh) {
                for (const item of prepared)
                    structuralPaths.push(item.entry.relPath);
            }
            else {
                const stmtOldIds = this.store.db.prepare("SELECT id FROM tx_symbols WHERE path = ? AND xmax IS NULL");
                for (const item of prepared) {
                    if (item.isNew) {
                        structuralPaths.push(item.entry.relPath);
                        continue;
                    }
                    const oldIds = stmtOldIds.all(item.entry.relPath).map((r) => r.id);
                    const newIds = item.symbols.map((s) => s.id);
                    const sameSet = oldIds.length === newIds.length &&
                        (() => {
                            const oldSet = new Set(oldIds);
                            return newIds.every((id) => oldSet.has(id));
                        })();
                    if (sameSet)
                        bodyOnlyPaths.push(item.entry.relPath);
                    else
                        structuralPaths.push(item.entry.relPath);
                }
            }
            const changedAndDeletedSet = new Set([...structuralPaths, ...bodyOnlyPaths]);
            // Only files pointing INTO structurally changed or deleted files need edge re-linking,
            // PLUS files holding `inferred` edges whose target symbol name/leaf became ambiguous (or unique)
            // because a structural change added/removed a symbol with the same name/leaf,
            // PLUS any existing files with unresolved imports now satisfied by newly added files.
            const affectedDependentPaths = new Set();
            if (!isInitial && !forceRefresh && structuralPaths.length > 0) {
                for (const p of structuralPaths) {
                    for (const edge of this.store.getEdges({ toPath: p })) {
                        if (!changedAndDeletedSet.has(edge.fromPath) && diskMap.has(edge.fromPath)) {
                            affectedDependentPaths.add(edge.fromPath);
                        }
                    }
                }
                // Incremental invalidation for global `inferred` edges when candidate sets change
                const changedNames = new Set();
                const stmtOldNames = this.store.db.prepare("SELECT name, leaf_name FROM tx_symbols WHERE path = ? AND xmax IS NULL");
                const preparedByPath = new Map(prepared.map((item) => [item.entry.relPath, item]));
                for (const p of structuralPaths) {
                    const oldRows = stmtOldNames.all(p);
                    const oldSet = new Set();
                    for (const r of oldRows) {
                        oldSet.add(r.name);
                        oldSet.add(r.leaf_name);
                    }
                    const newSet = new Set();
                    const item = preparedByPath.get(p);
                    if (item) {
                        for (const s of item.symbols) {
                            newSet.add(s.name);
                            newSet.add(s.leafName);
                        }
                    }
                    for (const n of oldSet)
                        if (!newSet.has(n))
                            changedNames.add(n);
                    for (const n of newSet)
                        if (!oldSet.has(n))
                            changedNames.add(n);
                }
                if (changedNames.size > 0) {
                    const inferredRows = this.store.db
                        .prepare(`SELECT DISTINCT e.from_path, s.name, s.leaf_name
               FROM tx_edges e
               JOIN tx_symbols s ON s.id = e.to_id AND s.xmax IS NULL
               WHERE e.xmax IS NULL AND e.confidence = 'inferred'`)
                        .all();
                    for (const r of inferredRows) {
                        if (changedAndDeletedSet.has(r.from_path) || !diskMap.has(r.from_path))
                            continue;
                        if (changedNames.has(r.name) || changedNames.has(r.leaf_name)) {
                            affectedDependentPaths.add(r.from_path);
                        }
                    }
                }
            }
            const newlyAddedPaths = prepared.filter((item) => item.isNew).map((item) => item.entry.relPath);
            if (!isInitial && newlyAddedPaths.length > 0) {
                const unresolvedRows = this.store.db
                    .prepare("SELECT from_path, specifier, is_relative, language FROM unresolved_imports")
                    .all();
                if (unresolvedRows.length > 0) {
                    const addedResolver = new ImportResolver(this.projectRoot, newlyAddedPaths);
                    for (const row of unresolvedRows) {
                        if (changedAndDeletedSet.has(row.from_path) || !diskMap.has(row.from_path))
                            continue;
                        if (affectedDependentPaths.has(row.from_path))
                            continue;
                        const resolved = addedResolver.resolve({ specifier: row.specifier, bindings: [], isRelative: row.is_relative === 1, lineNumber: 0 }, row.from_path, row.language);
                        if (resolved) {
                            affectedDependentPaths.add(row.from_path);
                        }
                    }
                }
            }
            // Close old MVCC versions (`xmax = newTx`)
            this.store.closeFileVersions(structuralPaths, newTx, false);
            this.store.closeFileVersions(bodyOnlyPaths, newTx, true);
            // Also close outgoing edges of affected dependent files so we can re-link them cleanly
            if (affectedDependentPaths.size > 0) {
                const depArr = [...affectedDependentPaths];
                const ph = depArr.map(() => "?").join(",");
                this.store.db
                    .prepare(`UPDATE tx_edges SET xmax = ? WHERE from_path IN (${ph}) AND type != 'co_changes' AND xmax IS NULL`)
                    .run(newTx, ...depArr);
            }
            // Insert new `tx_files` and `tx_symbols` versions (`xmin = newTx, xmax = NULL`)
            const newUnits = [];
            for (const { entry, facts, symbols: syms } of prepared) {
                const prev = liveByPath.get(entry.relPath);
                this.store.insertFileVersion({
                    path: entry.relPath,
                    fileHash: facts.fileHash,
                    language: facts.language,
                    mtimeMs: entry.mtimeMs,
                    size: entry.size,
                    lineCount: facts.lineCount,
                    pagerank: prev?.pagerank ?? 0,
                    churnCount: prev?.churnCount ?? 0,
                    lastChanged: prev?.lastChanged ?? null,
                }, newTx);
                this.store.insertSymbolVersions(syms, newTx);
                symbolsIndexed += syms.length;
                newUnits.push({ path: entry.relPath, facts, symbols: syms });
            }
            // Build resolution units for both newly changed files and affected dependent files
            const unitsToResolve = [...newUnits];
            for (const depPath of affectedDependentPaths) {
                const depFile = this.store.getFile(depPath);
                if (!depFile)
                    continue;
                const depFacts = this.store.getCasFile(depFile.fileHash);
                if (!depFacts)
                    continue;
                const depSyms = this.store.getSymbols({ path: depPath });
                unitsToResolve.push({ path: depPath, facts: depFacts, symbols: depSyms });
            }
            const allLivePaths = this.store.db.prepare("SELECT path FROM tx_files WHERE xmax IS NULL").all().map((r) => r.path);
            // Full/large re-index -> bulk in-memory symbol map; incremental delta -> O(changed) lazy SQLite lookup!
            let lookup;
            if (isInitial || unitsToResolve.length * 4 >= allLivePaths.length) {
                const allSymbolsByPath = new Map();
                for (const s of this.store.getSymbols()) {
                    const list = allSymbolsByPath.get(s.path) ?? [];
                    list.push(s);
                    allSymbolsByPath.set(s.path, list);
                }
                lookup = allSymbolsByPath;
            }
            else {
                lookup = new LazySqliteSymbolLookup(this.store);
            }
            const unresolvedOut = [];
            const resolvedEdges = resolveEdgesForFiles(this.projectRoot, unitsToResolve, allLivePaths, lookup, unresolvedOut);
            this.store.insertEdgeVersions(resolvedEdges, newTx);
            edgesCreated = resolvedEdges.length;
            // Refresh `unresolved_imports` for deleted and re-resolved files
            const pathsToRefreshUnresolved = [...deletedPaths, ...unitsToResolve.map((u) => u.path)];
            if (pathsToRefreshUnresolved.length > 0) {
                const delStmt = this.store.db.prepare("DELETE FROM unresolved_imports WHERE from_path = ?");
                for (const p of pathsToRefreshUnresolved)
                    delStmt.run(p);
            }
            if (unresolvedOut.length > 0) {
                const insStmt = this.store.db.prepare("INSERT OR REPLACE INTO unresolved_imports (from_path, specifier, is_relative, language) VALUES (?, ?, ?, ?)");
                for (const u of unresolvedOut) {
                    insStmt.run(u.fromPath, u.specifier, u.isRelative ? 1 : 0, u.language);
                }
            }
            this.store.setMeta("index_generation", INDEX_GENERATION);
            return newTx;
        });
        // Step 5: Optional Git intelligence (default on initial full index)
        if (options.includeGit ?? isInitial) {
            const intel = analyzeGitHistory(this.projectRoot);
            const liveSet = new Set(this.store.getFiles().map((f) => f.path));
            this.store.runAtomic(() => {
                this.store.updateFileChurn(intel.churn);
                const coEdges = intel.coChanges
                    .filter((c) => liveSet.has(c.fromPath) && liveSet.has(c.toPath))
                    .map((c) => ({
                    id: `co_changes:file:${c.fromPath}<->file:${c.toPath}`,
                    type: "co_changes",
                    fromId: `file:${c.fromPath}`,
                    toId: `file:${c.toPath}`,
                    fromPath: c.fromPath,
                    toPath: c.toPath,
                    confidence: "resolved",
                    data: { count: c.count, confidence: c.confidence },
                }));
                if (coEdges.length > 0) {
                    this.store.closeEdgesByTypes(["co_changes"], txId);
                    this.store.insertEdgeVersions(coEdges, txId);
                    edgesCreated += coEdges.length;
                }
            });
        }
        // Step 6: Optional PageRank centrality (default on initial index or >=5 changed files)
        if (options.includePageRank ?? (isInitial || toCommit.length + deletedPaths.length >= 5)) {
            const { fileRanks, symbolRanks } = computeLivePageRanks(this.store);
            this.store.runAtomic(() => {
                this.store.updatePageRanks(fileRanks, symbolRanks);
            });
        }
        return {
            txId,
            changed: true,
            filesScanned: diskMap.size,
            filesAdded,
            filesModified,
            filesDeleted: deletedPaths.length,
            symbolsIndexed,
            edgesCreated,
            casHits,
            casMisses,
            durationMs: Date.now() - startMs,
        };
    }
    /**
     * Fast targeted check for specific file paths before serving a read/outline/graph query.
     * Only triggers a full stat scan if the database is empty or requires an engine upgrade;
     * otherwise checks only `relPaths` and commits an atomic MVCC delta if any of them changed (~5ms).
     */
    ensureFreshForPaths(relPaths) {
        const head = this.store.getHeadTx();
        if (head === 0 || this.store.getMeta("index_generation") !== INDEX_GENERATION) {
            return this.sync({ kind: head === 0 ? "full_index" : "incremental" }).txId;
        }
        let dirty = false;
        for (const rel of relPaths) {
            const clean = rel.replace(/^(\.\/)+/, "");
            const abs = join(this.projectRoot, clean);
            const live = this.store.getFile(clean);
            if (!existsSync(abs)) {
                if (live) {
                    dirty = true;
                    break;
                }
                continue;
            }
            try {
                const st = statSync(abs);
                if (!live || live.mtimeMs !== st.mtimeMs || live.size !== st.size) {
                    dirty = true;
                    break;
                }
            }
            catch {
                dirty = true;
                break;
            }
        }
        if (!dirty)
            return this.store.getHeadTx();
        return this.sync({ kind: "auto_sync", includeGit: false, includePageRank: false }).txId;
    }
    /** Ensure workspace is synced before global queries (`atlas`, `locate`, `tx diff`). */
    ensureSynced() {
        if (this.store.getHeadTx() === 0) {
            return this.sync({ kind: "full_index" }).txId;
        }
        return this.sync({ kind: "auto_sync", includeGit: false }).txId;
    }
    // ─── Directory Walker ─────────────────────────────────────────────
    loadIgnoreRules() {
        const ig = ignore();
        for (const pattern of ALWAYS_IGNORED)
            ig.add(pattern);
        const gi = join(this.projectRoot, ".gitignore");
        if (existsSync(gi)) {
            try {
                ig.add(readFileSync(gi, "utf-8"));
            }
            catch {
                // ignore unreadable .gitignore
            }
        }
        return ig;
    }
    walkDirectory(dir, ig, out) {
        let entries;
        try {
            entries = readdirSync(dir);
        }
        catch {
            return;
        }
        for (const name of entries) {
            const absPath = join(dir, name);
            const relPath = relative(this.projectRoot, absPath).replace(/\\/g, "/");
            if (!relPath || ig.ignores(relPath))
                continue;
            let st;
            try {
                st = statSync(absPath);
            }
            catch {
                continue;
            }
            if (st.isDirectory()) {
                if (ig.ignores(`${relPath}/`))
                    continue;
                this.walkDirectory(absPath, ig, out);
            }
            else if (st.isFile()) {
                const ext = extname(absPath).toLowerCase();
                if (!this.supportedExts.has(ext))
                    continue;
                out.set(relPath, { relPath, absPath, mtimeMs: st.mtimeMs, size: st.size });
            }
        }
    }
}
//# sourceMappingURL=sync.js.map