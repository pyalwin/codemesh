/**
 * Directed PageRank centrality scoring over the live MVCC graph.
 * Computes hub importance for both files (via imports/co_changes) and symbols (via calls/extends).
 */

import { createRequire } from "node:module";
import type { CodeMeshStore } from "../engine/mvcc.js";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const GraphModule = require("graphology");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pagerankModule = require("graphology-metrics/centrality/pagerank");

interface MinimalGraph {
  order: number;
  mergeNode(node: string): void;
  hasNode(node: string): boolean;
  mergeDirectedEdge(source: string, target: string): void;
}

const DirectedGraphCtor = (GraphModule.DirectedGraph ?? GraphModule.default ?? GraphModule) as new (opts?: {
  multi?: boolean;
  allowSelfLoops?: boolean;
}) => MinimalGraph;

const runPagerank = (pagerankModule.default ?? pagerankModule) as (
  graph: MinimalGraph,
  opts: { alpha: number; maxIterations: number; tolerance: number },
) => Record<string, number>;

export function computeLivePageRanks(store: CodeMeshStore): {
  fileRanks: Map<string, number>;
  symbolRanks: Map<string, number>;
} {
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
    if (e.fromId === e.toId) continue;
    if (!graph.hasNode(e.fromId) || !graph.hasNode(e.toId)) continue;
    graph.mergeDirectedEdge(e.fromId, e.toId);
  }

  const fileRanks = new Map<string, number>();
  const symbolRanks = new Map<string, number>();

  if (graph.order === 0) return { fileRanks, symbolRanks };

  const scores = runPagerank(graph, { alpha: 0.85, maxIterations: 50, tolerance: 1e-6 });
  for (const [nodeId, score] of Object.entries(scores)) {
    const rounded = Math.round(score * 1e6) / 1e6;
    if (nodeId.startsWith("file:")) {
      fileRanks.set(nodeId.slice(5), rounded);
    } else if (nodeId.startsWith("symbol:")) {
      symbolRanks.set(nodeId, rounded);
    }
  }

  return { fileRanks, symbolRanks };
}
