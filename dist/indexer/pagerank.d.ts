/**
 * Directed PageRank centrality scoring over the live MVCC graph.
 * Computes hub importance for both files (via imports/co_changes) and symbols (via calls/extends).
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
export declare function computeLivePageRanks(store: CodeMeshStore): {
    fileRanks: Map<string, number>;
    symbolRanks: Map<string, number>;
};
