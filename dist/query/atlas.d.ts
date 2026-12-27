/**
 * `codemesh_atlas` — Canonical, deterministic repository & module architecture map.
 *
 * Precomputed/cached per `(txId, path, depth)` in `view_cache`, so repeated sessions
 * and subagents get byte-identical macro orientation in <1ms with zero model drift.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ResolvedNote } from "../engine/types.js";
export interface AtlasInput {
    path?: string;
    depth?: number;
    asOfTx?: number;
    sessionId?: string;
    maxBytes?: number;
}
export interface AtlasHubFile {
    path: string;
    lineCount: number;
    incomingImports: number;
    churnCount: number;
    topSymbols: Array<{
        name: string;
        kind: string;
        lineStart: number;
        lineEnd: number;
    }>;
}
export interface AtlasModule {
    modulePath: string;
    fileCount: number;
    totalLines: number;
    hubs: AtlasHubFile[];
}
export interface AtlasModuleEdge {
    from: string;
    to: string;
    count: number;
}
export interface AtlasOutput {
    txId: number;
    scopePath: string;
    stats: {
        files: number;
        symbols: number;
        edges: number;
        totalLines: number;
        languages: Record<string, number>;
    };
    modules: AtlasModule[];
    moduleDependencies: AtlasModuleEdge[];
    coChanges: Array<{
        from: string;
        to: string;
        count: number;
        confidence: number;
    }>;
    notes: ResolvedNote[];
}
export declare function queryAtlas(store: CodeMeshStore, sync: SyncEngine, input?: AtlasInput): AtlasOutput;
