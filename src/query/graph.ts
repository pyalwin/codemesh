/**
 * `codemesh_graph` — Multi-hop relational traversal over typed MVCC edges
 * (`calls`, `extends`, `imports`, `co_changes`) with explicit confidence tags
 * (`resolved` vs `inferred`) and exact `file:Lstart-Lend` coordinates at every hop.
 */

import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { EdgeConfidence, EdgeType, ResolvedNote, SymbolKind, TxFile, TxSymbol } from "../engine/types.js";

export interface GraphInput {
  /** File path, `file:<path>`, `symbol:<path>:<name>`, `<path>:<Symbol>`, or unique symbol name. */
  target: string;
  direction?: "out" | "in" | "both";
  depth?: number;
  edgeTypes?: EdgeType[];
  asOfTx?: number;
  sessionId?: string;
  maxBytes?: number;
}

export interface GraphHop {
  depth: number;
  direction: "out" | "in";
  edgeType: EdgeType;
  confidence: EdgeConfidence;
  fromId: string;
  nodeId: string;
  path: string;
  name: string;
  kind: SymbolKind | "file";
  lineStart?: number;
  lineEnd?: number;
  signature?: string;
  callLine?: number;
}

export interface GraphOutput {
  txId: number;
  status: "ok" | "not_found" | "ambiguous";
  target: string;
  root?: {
    id: string;
    path: string;
    name: string;
    kind: SymbolKind | "file";
    lineStart?: number;
    lineEnd?: number;
    signature?: string;
    notes: ResolvedNote[];
  };
  ambiguousCandidates?: Array<{ id: string; path: string; name: string; kind: SymbolKind; lineStart: number; lineEnd: number }>;
  outgoing: GraphHop[];
  incoming: GraphHop[];
  coChanges: Array<{ path: string; count: number; confidence: number }>;
}

function resolveTarget(
  store: CodeMeshStore,
  rawTarget: string,
  txId: number,
): { kind: "file"; file: TxFile } | { kind: "symbol"; sym: TxSymbol } | { kind: "ambiguous"; candidates: TxSymbol[] } | { kind: "not_found" } {
  const t = rawTarget.trim();
  if (!t) return { kind: "not_found" };

  if (t.startsWith("file:")) {
    const f = store.getFile(t.slice(5), txId);
    return f ? { kind: "file", file: f } : { kind: "not_found" };
  }
  if (t.startsWith("symbol:")) {
    const s = store.getSymbolById(t, txId);
    return s ? { kind: "symbol", sym: s } : { kind: "not_found" };
  }

  // Exact file path?
  const clean = t.replace(/^(\.\/)+/, "");
  const asFile = store.getFile(clean, txId);
  if (asFile) return { kind: "file", file: asFile };

  // `path:Symbol` shorthand?
  const colon = clean.indexOf(":");
  if (colon > 0) {
    const p = clean.slice(0, colon);
    const name = clean.slice(colon + 1);
    const hits = store.getSymbols({ asOfTx: txId, path: p, name });
    if (hits.length === 1) return { kind: "symbol", sym: hits[0] };
    if (hits.length > 1) return { kind: "ambiguous", candidates: hits };
    const leafHits = store.getSymbols({ asOfTx: txId, path: p, leafName: name });
    if (leafHits.length === 1) return { kind: "symbol", sym: leafHits[0] };
    if (leafHits.length > 1) return { kind: "ambiguous", candidates: leafHits };
  }

  // Exact qualified symbol name?
  const byName = store.getSymbols({ asOfTx: txId, name: t });
  if (byName.length === 1) return { kind: "symbol", sym: byName[0] };
  if (byName.length > 1) return { kind: "ambiguous", candidates: byName };

  // Exact leaf symbol name?
  const byLeaf = store.getSymbols({ asOfTx: txId, leafName: t });
  if (byLeaf.length === 1) return { kind: "symbol", sym: byLeaf[0] };
  if (byLeaf.length > 1) return { kind: "ambiguous", candidates: byLeaf };

  return { kind: "not_found" };
}

export function queryGraph(store: CodeMeshStore, sync: SyncEngine, input: GraphInput): GraphOutput {
  const txId = input.asOfTx !== undefined ? input.asOfTx : sync.ensureSynced();
  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const direction = input.direction ?? "both";
  const maxDepth = Math.max(1, Math.min(3, input.depth ?? 2));
  const resolved = resolveTarget(store, input.target, txId);

  if (resolved.kind === "not_found") {
    return { txId, status: "not_found", target: input.target, outgoing: [], incoming: [], coChanges: [] };
  }
  if (resolved.kind === "ambiguous") {
    return {
      txId,
      status: "ambiguous",
      target: input.target,
      ambiguousCandidates: resolved.candidates.slice(0, 12).map((s) => ({
        id: s.id,
        path: s.path,
        name: s.name,
        kind: s.kind,
        lineStart: s.lineStart,
        lineEnd: s.lineEnd,
      })),
      outgoing: [],
      incoming: [],
      coChanges: [],
    };
  }

  const rootId = resolved.kind === "file" ? `file:${resolved.file.path}` : resolved.sym.id;
  const rootPath = resolved.kind === "file" ? resolved.file.path : resolved.sym.path;
  const allowedTypes: EdgeType[] =
    input.edgeTypes && input.edgeTypes.length > 0
      ? input.edgeTypes
      : resolved.kind === "file"
        ? ["imports", "calls"]
        : ["calls", "extends"];

  const describeNode = (
    nodeId: string,
  ): { path: string; name: string; kind: SymbolKind | "file"; lineStart?: number; lineEnd?: number; signature?: string } | null => {
    if (nodeId.startsWith("file:")) {
      const p = nodeId.slice(5);
      const f = store.getFile(p, txId);
      if (!f) return null;
      return { path: f.path, name: f.path, kind: "file", lineStart: 1, lineEnd: f.lineCount };
    }
    const s = store.getSymbolById(nodeId, txId);
    if (!s) return null;
    return {
      path: s.path,
      name: s.name,
      kind: s.kind,
      lineStart: s.lineStart,
      lineEnd: s.lineEnd,
      signature: s.signature,
    };
  };

  const traverse = (dir: "out" | "in"): GraphHop[] => {
    const hops: GraphHop[] = [];
    const visited = new Set<string>([rootId]);
    let frontier: string[] = [rootId];
    const MAX_HOPS = 40;

    for (let d = 1; d <= maxDepth && frontier.length > 0 && hops.length < MAX_HOPS; d++) {
      const nextFrontier: string[] = [];
      for (const curId of frontier) {
        const edges =
          dir === "out"
            ? store.getEdges({ asOfTx: txId, fromId: curId, types: allowedTypes })
            : store.getEdges({ asOfTx: txId, toId: curId, types: allowedTypes });

        // Prioritize `resolved` edges before `inferred`
        edges.sort((a, b) => (a.confidence === b.confidence ? a.id.localeCompare(b.id) : a.confidence === "resolved" ? -1 : 1));

        for (const e of edges) {
          const neighborId = dir === "out" ? e.toId : e.fromId;
          if (visited.has(neighborId)) continue;
          const info = describeNode(neighborId);
          if (!info) continue;
          visited.add(neighborId);
          hops.push({
            depth: d,
            direction: dir,
            edgeType: e.type,
            confidence: e.confidence,
            fromId: curId,
            nodeId: neighborId,
            path: info.path,
            name: info.name,
            kind: info.kind,
            lineStart: info.lineStart,
            lineEnd: info.lineEnd,
            signature: info.signature,
            callLine: typeof e.data?.line === "number" ? e.data.line : undefined,
          });
          nextFrontier.push(neighborId);
          if (hops.length >= MAX_HOPS) break;
        }
        if (hops.length >= MAX_HOPS) break;
      }
      frontier = nextFrontier;
    }
    return hops;
  };

  const outgoing = direction === "in" ? [] : traverse("out");
  const incoming = direction === "out" ? [] : traverse("in");

  // Always include file-level git co-changes as bonus structural context
  const coEdges = [
    ...store.getEdges({ asOfTx: txId, fromId: `file:${rootPath}`, types: ["co_changes"] }),
    ...store.getEdges({ asOfTx: txId, toId: `file:${rootPath}`, types: ["co_changes"] }),
  ];
  const coChanges = coEdges
    .map((e) => ({
      path: e.fromPath === rootPath ? e.toPath : e.fromPath,
      count: Number(e.data?.count ?? 0),
      confidence: Number(e.data?.confidence ?? 0),
    }))
    .sort((a, b) => b.count - a.count || b.confidence - a.confidence)
    .slice(0, 6);

  const notes = store.listResolvedNotes({ targetId: rootId, asOfTx: txId });

  return {
    txId,
    status: "ok",
    target: input.target,
    root:
      resolved.kind === "file"
        ? {
            id: rootId,
            path: resolved.file.path,
            name: resolved.file.path,
            kind: "file",
            lineStart: 1,
            lineEnd: resolved.file.lineCount,
            notes,
          }
        : {
            id: rootId,
            path: resolved.sym.path,
            name: resolved.sym.name,
            kind: resolved.sym.kind,
            lineStart: resolved.sym.lineStart,
            lineEnd: resolved.sym.lineEnd,
            signature: resolved.sym.signature,
            notes,
          },
    outgoing,
    incoming,
    coChanges,
  };
}
