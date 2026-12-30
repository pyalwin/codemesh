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
import type { CodeMeshStore } from "./mvcc.js";
import type { TxKind } from "./types.js";
/** Combined parser + call-binder generation stored in `engine_meta` to auto-invalidate stale workspaces on upgrade. */
export declare const INDEX_GENERATION = "v2.5:b2.4";
export interface SyncOptions {
    /** Force re-evaluation of all files even when mtime/size match. */
    force?: boolean;
    /** Run git churn + co-change analysis (default: true on initial index). */
    includeGit?: boolean;
    /** Recompute PageRank centrality (default: true on initial index or >=5 changed files). */
    includePageRank?: boolean;
    /** Transaction kind recorded in `transactions`. */
    kind?: TxKind;
}
export interface SyncResult {
    txId: number;
    changed: boolean;
    filesScanned: number;
    filesAdded: number;
    filesModified: number;
    filesDeleted: number;
    symbolsIndexed: number;
    edgesCreated: number;
    casHits: number;
    casMisses: number;
    durationMs: number;
}
export declare class SyncEngine {
    private readonly store;
    private readonly projectRoot;
    private readonly supportedExts;
    constructor(store: CodeMeshStore, projectRoot: string);
    /**
     * Synchronize the MVCC store with the current workspace on disk.
     * No-op (0 new transactions) when no files changed.
     */
    sync(options?: SyncOptions): SyncResult;
    /**
     * Fast targeted check for specific file paths before serving a read/outline/graph query.
     * Only triggers a full stat scan if the database is empty or requires an engine upgrade;
     * otherwise checks only `relPaths` and commits an atomic MVCC delta if any of them changed (~5ms).
     */
    ensureFreshForPaths(relPaths: string[]): number;
    /** Ensure workspace is synced before global queries (`atlas`, `locate`, `tx diff`). */
    ensureSynced(): number;
    private loadIgnoreRules;
    private walkDirectory;
}
