/**
 * `codemesh_atlas` — Canonical, deterministic repository & module architecture map.
 *
 * Precomputed/cached per `(txId, path, depth)` in `view_cache`, so repeated sessions
 * and subagents get byte-identical macro orientation in <1ms with zero model drift.
 */

import { dirname } from "node:path";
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
  topSymbols: Array<{ name: string; kind: string; lineStart: number; lineEnd: number }>;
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
  coChanges: Array<{ from: string; to: string; count: number; confidence: number }>;
  notes: ResolvedNote[];
}

function cleanPrefix(p?: string): string {
  if (!p) return "";
  return p.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

function moduleBucket(relPath: string, scopePrefix: string, depth: number): string {
  const rel = scopePrefix && relPath.startsWith(`${scopePrefix}/`) ? relPath.slice(scopePrefix.length + 1) : relPath;
  const dir = dirname(rel);
  if (dir === "." || !dir) return scopePrefix || ".";
  const parts = dir.split("/").slice(0, depth);
  return scopePrefix ? `${scopePrefix}/${parts.join("/")}` : parts.join("/");
}

export function queryAtlas(store: CodeMeshStore, sync: SyncEngine, input: AtlasInput = {}): AtlasOutput {
  const txId = input.asOfTx !== undefined ? input.asOfTx : sync.ensureSynced();
  const scopePrefix = cleanPrefix(input.path);
  const depth = Math.max(1, Math.min(4, input.depth ?? 2));

  if (input.sessionId) {
    store.touchSession(input.sessionId, txId);
  }

  const cacheKey = `atlas:${scopePrefix}:${depth}`;
  const cached = store.getCachedView<AtlasOutput>(cacheKey, txId);
  if (cached) {
    // Always refresh notes live since pinning a note doesn't necessarily bump structural files
    return {
      ...cached,
      notes: store.listResolvedNotes({ pathPrefix: scopePrefix || undefined, asOfTx: txId }).slice(0, 10),
    };
  }

  const files = store.getFiles(txId, scopePrefix || undefined);
  const symbols = store.getSymbols({ asOfTx: txId, pathPrefix: scopePrefix || undefined });
  const edges = store.getEdges({ asOfTx: txId });

  const fileSet = new Set(files.map((f) => f.path));
  const languages: Record<string, number> = {};
  let totalLines = 0;
  for (const f of files) {
    totalLines += f.lineCount;
    languages[f.language] = (languages[f.language] ?? 0) + 1;
  }

  // Count incoming imports per file and inter-module import flows
  const incomingByFile = new Map<string, number>();
  const modDepCounts = new Map<string, number>();
  const coChanges: Array<{ from: string; to: string; count: number; confidence: number }> = [];
  let scopedEdges = 0;

  for (const e of edges) {
    if (!fileSet.has(e.fromPath) && !fileSet.has(e.toPath)) continue;
    scopedEdges++;
    if (e.type === "imports" && fileSet.has(e.fromPath) && fileSet.has(e.toPath)) {
      incomingByFile.set(e.toPath, (incomingByFile.get(e.toPath) ?? 0) + 1);
      const mFrom = moduleBucket(e.fromPath, scopePrefix, depth);
      const mTo = moduleBucket(e.toPath, scopePrefix, depth);
      if (mFrom !== mTo) {
        const key = `${mFrom}\0${mTo}`;
        modDepCounts.set(key, (modDepCounts.get(key) ?? 0) + 1);
      }
    } else if (e.type === "co_changes" && fileSet.has(e.fromPath) && fileSet.has(e.toPath)) {
      coChanges.push({
        from: e.fromPath,
        to: e.toPath,
        count: Number(e.data?.count ?? 0),
        confidence: Number(e.data?.confidence ?? 0),
      });
    }
  }

  // Group top symbols by file
  const symsByFile = new Map<string, typeof symbols>();
  for (const s of symbols) {
    // Prefer top-level classes/interfaces/structs/functions for macro atlas clarity
    if (s.kind === "method" || s.kind === "variable") continue;
    const list = symsByFile.get(s.path) ?? [];
    list.push(s);
    symsByFile.set(s.path, list);
  }

  // Group files into deterministic module buckets
  const byMod = new Map<string, typeof files>();
  for (const f of files) {
    const bucket = moduleBucket(f.path, scopePrefix, depth);
    const list = byMod.get(bucket) ?? [];
    list.push(f);
    byMod.set(bucket, list);
  }

  const modules: AtlasModule[] = [];
  for (const [modPath, modFiles] of [...byMod.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ranked = [...modFiles].sort((a, b) => {
      const scoreA = a.pagerank * 100 + (incomingByFile.get(a.path) ?? 0) * 0.5;
      const scoreB = b.pagerank * 100 + (incomingByFile.get(b.path) ?? 0) * 0.5;
      return scoreB - scoreA || a.path.localeCompare(b.path);
    });

    const hubs: AtlasHubFile[] = ranked.slice(0, 5).map((f) => {
      const fSyms = (symsByFile.get(f.path) ?? [])
        .sort((a, b) => Number(b.exported) - Number(a.exported) || b.pagerank - a.pagerank || a.lineStart - b.lineStart)
        .slice(0, 5)
        .map((s) => ({ name: s.name, kind: s.kind, lineStart: s.lineStart, lineEnd: s.lineEnd }));
      return {
        path: f.path,
        lineCount: f.lineCount,
        incomingImports: incomingByFile.get(f.path) ?? 0,
        churnCount: f.churnCount,
        topSymbols: fSyms,
      };
    });

    modules.push({
      modulePath: modPath,
      fileCount: modFiles.length,
      totalLines: modFiles.reduce((acc, f) => acc + f.lineCount, 0),
      hubs,
    });
  }

  const moduleDependencies: AtlasModuleEdge[] = [...modDepCounts.entries()]
    .map(([key, count]) => {
      const [from, to] = key.split("\0");
      return { from, to, count };
    })
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .slice(0, 20);

  coChanges.sort((a, b) => b.count - a.count || b.confidence - a.confidence || a.from.localeCompare(b.from));

  const output: AtlasOutput = {
    txId,
    scopePath: scopePrefix || ".",
    stats: {
      files: files.length,
      symbols: symbols.length,
      edges: scopedEdges,
      totalLines,
      languages,
    },
    modules,
    moduleDependencies,
    coChanges: coChanges.slice(0, 10),
    notes: store.listResolvedNotes({ pathPrefix: scopePrefix || undefined, asOfTx: txId }).slice(0, 10),
  };

  store.putCachedView(cacheKey, txId, output);
  return output;
}
