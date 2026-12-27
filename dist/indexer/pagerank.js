/**
 * Directed PageRank centrality scoring over the live MVCC graph.
 * Computes hub importance for both files (via imports/co_changes) and symbols (via calls/extends).
 */
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const GraphModule = require("graphology");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pagerankModule = require("graphology-metrics/centrality/pagerank");
const DirectedGraphCtor = (GraphModule.DirectedGraph ?? GraphModule.default ?? GraphModule);
const runPagerank = (pagerankModule.default ?? pagerankModule);
export function computeLivePageRanks(store) {
    const files = store.getFiles();
    const symbols = store.getSymbols();
    const edges = store.getEdges();
    const graph = new DirectedGraphCtor({ multi: false, allowSelfLoops: false });
    for (const f of files) {
        graph.mergeNode(`file:${f.path}`);
    }
    for (const s of symbols) {
        graph.mergeNode(s.id);
    }
    for (const e of edges) {
        if (e.fromId === e.toId)
            continue;
        if (!graph.hasNode(e.fromId) || !graph.hasNode(e.toId))
            continue;
        graph.mergeDirectedEdge(e.fromId, e.toId);
    }
    const fileRanks = new Map();
    const symbolRanks = new Map();
    if (graph.order === 0)
        return { fileRanks, symbolRanks };
    const scores = runPagerank(graph, { alpha: 0.85, maxIterations: 50, tolerance: 1e-6 });
    for (const [nodeId, score] of Object.entries(scores)) {
        const rounded = Math.round(score * 1e6) / 1e6;
        if (nodeId.startsWith("file:")) {
            fileRanks.set(nodeId.slice(5), rounded);
        }
        else if (nodeId.startsWith("symbol:")) {
            symbolRanks.set(nodeId, rounded);
        }
    }
    return { fileRanks, symbolRanks };
}
//# sourceMappingURL=pagerank.js.map