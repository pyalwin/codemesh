/**
 * `codemesh_locate` — Multi-index unified locator (Exact B-Tree + FTS5 + Trigram +
 * Span-Projected Body Search) with MVCC snapshot isolation and multi-query batching.
 *
 * Eliminates the v1 blind spot where symbol-only search missed body text, error
 * strings, attributes, or dynamic receiver calls. Separates Definitions from
 * References and projects every raw body hit onto its enclosing indexed symbol.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ResolvedNote, SymbolKind, TxFile, TxSymbol } from "../engine/types.js";
import { computeCasKey } from "../indexer/parser.js";

export interface LocateInput {
  /** Single query string (symbol name, path:Symbol, concept, or literal text). */
  query?: string;
  /** Batch up to 8 queries in one turn to avoid sequential search round-trips. */
  queries?: string[];
  path?: string;
  kind?: SymbolKind;
  limit?: number;
  includeReferences?: boolean;
  asOfTx?: number;
  sessionId?: string;
  maxBytes?: number;
}

export interface LocatedDefinition {
  id: string;
  path: string;
  name: string;
  kind: SymbolKind;
  lineStart: number;
  lineEnd: number;
  signature: string;
  doc: string;
  matchReason: "exact_id" | "exact_name" | "exact_leaf" | "fts" | "trigram";
  incoming: number;
  outgoing: number;
  notes: ResolvedNote[];
}

export interface LocatedReference {
  path: string;
  line: number;
  snippet: string;
  enclosingSymbol: {
    id: string;
    name: string;
    kind: SymbolKind;
    lineStart: number;
    lineEnd: number;
  } | null;
}

export interface LocateOutput {
  txId: number;
  query: string;
  definitions: LocatedDefinition[];
  totalDefinitions: number;
  references: LocatedReference[];
  totalReferences: number;
  /** True when body reference search was skipped or filtered to preserve pinned `asOfTx` snapshot isolation. */
  referencesIncomplete?: boolean;
  /** Count of files on disk whose content no longer matched the pinned `asOfTx` snapshot. */
  skippedStaleFiles?: number;
  referencesNote?: string;
  /** Present when multiple queries were passed in `queries`. */
  batch?: LocateOutput[];
}

function tokenize(text: string): string[] {
  return [
    ...new Set(
      text
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((t) => t.length >= 2),
    ),
  ];
}

function termCoverage(sym: TxSymbol, queryTerms: string[]): number {
  if (queryTerms.length === 0) return 0;
  const hay = new Set(tokenize(`${sym.path} ${sym.name} ${sym.signature} ${sym.doc}`));
  let hits = 0;
  for (const t of queryTerms) if (hay.has(t)) hits++;
  return hits;
}

function verifySnapshotFileOnDisk(projectRoot: string, file: TxFile): boolean {
  try {
    const bytes = readFileSync(join(projectRoot, file.path));
    return computeCasKey(file.language, bytes) === file.fileHash;
  } catch {
    return false;
  }
}

function countDriftedSnapshotFiles(
  projectRoot: string,
  snapshotFiles: Map<string, TxFile>,
  verifiedCache: Map<string, boolean>,
): number {
  let drifted = 0;
  for (const [relPath, txFile] of snapshotFiles) {
    const cached = verifiedCache.get(relPath);
    if (cached !== undefined) {
      if (!cached) drifted++;
      continue;
    }
    try {
      const st = statSync(join(projectRoot, relPath));
      if (st.mtimeMs === txFile.mtimeMs && st.size === txFile.size) {
        verifiedCache.set(relPath, true);
        continue;
      }
      const ok = verifySnapshotFileOnDisk(projectRoot, txFile);
      verifiedCache.set(relPath, ok);
      if (!ok) drifted++;
    } catch {
      verifiedCache.set(relPath, false);
      drifted++;
    }
  }
  return drifted;
}

interface BodySearchResult {
  hits: Array<{ path: string; line: number; text: string }>;
  cappedFiles: number;
  truncated: boolean;
}

function searchBodyLines(
  projectRoot: string,
  query: string,
  indexedPaths: Set<string>,
  pathPrefix?: string,
  maxRawHits = 80,
  perFileCap = 10,
): BodySearchResult {
  const cleanQuery = query.trim();
  if (cleanQuery.length < 2) return { hits: [], cappedFiles: 0, truncated: false };

  // Prefer ripgrep (`rg --fixed-strings --line-number --no-heading`) for speed.
  // Request `perFileCap + 1` per file so we detect per-file truncation reliably instead of silently dropping matches.
  try {
    const target = pathPrefix ? join(projectRoot, pathPrefix) : projectRoot;
    const stdout = execFileSync(
      "rg",
      [
        "--fixed-strings",
        "--line-number",
        "--no-heading",
        "--color=never",
        `--max-count=${perFileCap + 1}`,
        "--max-filesize=1M",
        "--glob=!.git",
        "--glob=!node_modules",
        "--glob=!.codemesh",
        "--glob=!dist",
        "--",
        cleanQuery,
        target,
      ],
      {
        cwd: projectRoot,
        encoding: "utf-8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const hits: Array<{ path: string; line: number; text: string }> = [];
    const perFileCount = new Map<string, number>();
    const cappedSet = new Set<string>();
    let truncated = false;
    for (const rawLine of stdout.split("\n")) {
      if (!rawLine) continue;
      let relPath: string;
      let lineNum: number;
      let text: string;
      if (pathPrefix && indexedPaths.has(pathPrefix)) {
        const m = rawLine.match(/^(\d+):(.*)$/);
        if (!m) continue;
        relPath = pathPrefix;
        lineNum = Number(m[1]);
        text = m[2].trim();
      } else {
        const m = rawLine.match(/^(.+?):(\d+):(.*)$/);
        if (!m) continue;
        relPath = m[1]
          .replace(projectRoot + "/", "")
          .replace(/^(\.\/)+/, "")
          .replace(/\\/g, "/");
        lineNum = Number(m[2]);
        text = m[3].trim();
      }
      if (!indexedPaths.has(relPath)) continue;
      const prevCount = perFileCount.get(relPath) ?? 0;
      if (prevCount >= perFileCap) {
        cappedSet.add(relPath);
        truncated = true;
        continue;
      }
      if (hits.length >= maxRawHits) {
        truncated = true;
        break;
      }
      perFileCount.set(relPath, prevCount + 1);
      hits.push({ path: relPath, line: lineNum, text: text.slice(0, 140) });
    }
    return { hits, cappedFiles: cappedSet.size, truncated };
  } catch (err: unknown) {
    // rg exits 1 when no matches found — that's not an error
    const status = (err as { status?: number })?.status;
    if (status === 1) return { hits: [], cappedFiles: 0, truncated: false };
  }

  // Pure-JS streaming fallback if `rg` is unavailable
  const hits: Array<{ path: string; line: number; text: string }> = [];
  const cappedSet = new Set<string>();
  let truncated = false;
  const lowerQ = cleanQuery.toLowerCase();
  for (const relPath of indexedPaths) {
    if (pathPrefix && relPath !== pathPrefix && !relPath.startsWith(`${pathPrefix}/`)) continue;
    try {
      const lines = readFileSync(join(projectRoot, relPath), "utf-8").split("\n");
      let fileHits = 0;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(lowerQ)) {
          if (fileHits >= perFileCap) {
            cappedSet.add(relPath);
            truncated = true;
            break;
          }
          if (hits.length >= maxRawHits) {
            truncated = true;
            return { hits, cappedFiles: cappedSet.size, truncated };
          }
          fileHits++;
          hits.push({ path: relPath, line: i + 1, text: lines[i].trim().slice(0, 140) });
        }
      }
    } catch {
      continue;
    }
  }
  return { hits, cappedFiles: cappedSet.size, truncated };
}

function runSingleLocate(
  store: CodeMeshStore,
  projectRoot: string,
  txId: number,
  isPinned: boolean,
  headTx: number,
  rawQuery: string,
  opts: {
    pathPrefix?: string;
    kind?: SymbolKind;
    limit: number;
    includeRefs: boolean;
    snapshotFiles?: Map<string, TxFile>;
    verifiedCache?: Map<string, boolean>;
    notesByTarget?: Map<string, ResolvedNote[]>;
  },
): LocateOutput {
  const query = rawQuery.trim();
  const { pathPrefix, kind, limit, includeRefs } = opts;

  if (!query) {
    return { txId, query, definitions: [], totalDefinitions: 0, references: [], totalReferences: 0 };
  }

  type Candidate = { sym: TxSymbol; tier: number; reason: LocatedDefinition["matchReason"]; rank: number };
  const byId = new Map<string, Candidate>();

  const add = (sym: TxSymbol, tier: number, reason: LocatedDefinition["matchReason"], rank: number): void => {
    if (kind && sym.kind !== kind) return;
    const prev = byId.get(sym.id);
    if (!prev || tier < prev.tier || (tier === prev.tier && rank > prev.rank)) {
      byId.set(sym.id, { sym, tier, reason, rank });
    }
  };

  // 1. Exact ID lookup
  if (query.startsWith("symbol:")) {
    const exact = store.getSymbolById(query, txId);
    if (exact) add(exact, 0, "exact_id", Number.POSITIVE_INFINITY);
  }

  // Support `path:Symbol` shorthand (e.g. `pydantic/fields.py:FieldInfo.get_default`)
  const colonIdx = query.indexOf(":");
  if (colonIdx > 0 && !query.startsWith("symbol:") && !query.startsWith("file:")) {
    const maybePath = query.slice(0, colonIdx);
    const maybeName = query.slice(colonIdx + 1);
    for (const s of store.getSymbols({ asOfTx: txId, path: maybePath, name: maybeName })) {
      add(s, 0, "exact_name", Number.POSITIVE_INFINITY);
    }
  }

  // 2. Exact qualified name & exact leaf name
  for (const s of store.getSymbols({ asOfTx: txId, pathPrefix, name: query, kind })) {
    add(s, 1, "exact_name", Number.POSITIVE_INFINITY);
  }
  if (!/[.\s/:]/.test(query)) {
    for (const s of store.getSymbols({ asOfTx: txId, pathPrefix, leafName: query, kind })) {
      add(s, s.name === query ? 1 : 2, s.name === query ? "exact_name" : "exact_leaf", Number.POSITIVE_INFINITY);
    }
  }

  // 3. FTS5 lexical search
  const hasExactDef = [...byId.values()].some((c) => c.tier <= 2);
  if (!hasExactDef) {
    for (const hit of store.searchFts(query, { asOfTx: txId, pathPrefix, kind, limit: 40 })) {
      add(hit.symbol, 3, "fts", hit.rank);
    }
  }

  // 4. Span-projected body references (strictly verified against snapshot when pinned via `asOfTx`)
  const references: LocatedReference[] = [];
  let totalReferences = 0;
  let referencesIncomplete = false;
  let skippedStaleFiles = 0;
  let referencesNote: string | undefined;

  if (includeRefs) {
    if (isPinned && txId !== headTx) {
      referencesIncomplete = true;
      referencesNote = `body search skipped for historical snapshot tx:${txId} (head is tx:${headTx})`;
    } else {
      const snapshotFiles =
        opts.snapshotFiles ?? new Map(store.getFiles(txId, pathPrefix).map((f) => [f.path, f]));
      const verifiedCache = opts.verifiedCache ?? new Map<string, boolean>();
      const livePaths = new Set(snapshotFiles.keys());

      const exactDefLines = new Set(
        [...byId.values()].filter((c) => c.tier <= 2).map((c) => `${c.sym.path}:${c.sym.lineStart}`),
      );
      const perFileCap = Math.max(10, limit);
      const bodyRes = searchBodyLines(projectRoot, query, livePaths, pathPrefix, Math.max(60, limit * 4), perFileCap);

      const seenEnclosing = new Set<string>();
      const projected: LocatedReference[] = [];
      for (const hit of bodyRes.hits) {
        if (exactDefLines.has(`${hit.path}:${hit.line}`)) continue;

        // When pinned via `asOfTx`, verify the file on disk still matches the snapshot's CAS hash!
        // Never leak unsynced disk edits into a pinned historical/head snapshot query.
        if (isPinned) {
          const txFile = snapshotFiles.get(hit.path);
          if (!txFile) continue;
          let verified = verifiedCache.get(hit.path);
          if (verified === undefined) {
            verified = verifySnapshotFileOnDisk(projectRoot, txFile);
            verifiedCache.set(hit.path, verified);
          }
          if (!verified) continue;
        }

        const owner = store.findEnclosingSymbol(hit.path, hit.line, txId);
        const dedupKey = owner ? `${owner.id}:${hit.line}` : `${hit.path}:${hit.line}`;
        if (seenEnclosing.has(dedupKey)) continue;
        seenEnclosing.add(dedupKey);
        projected.push({
          path: hit.path,
          line: hit.line,
          snippet: hit.text,
          enclosingSymbol: owner
            ? {
                id: owner.id,
                name: owner.name,
                kind: owner.kind,
                lineStart: owner.lineStart,
                lineEnd: owner.lineEnd,
              }
            : null,
        });
      }

      const noteParts: string[] = [];
      if (isPinned) {
        skippedStaleFiles = countDriftedSnapshotFiles(projectRoot, snapshotFiles, verifiedCache);
        if (skippedStaleFiles > 0) {
          referencesIncomplete = true;
          noteParts.push(`skipped ${skippedStaleFiles} file(s) modified on disk since pinned tx:${txId}`);
        }
      }
      if (bodyRes.truncated) {
        referencesIncomplete = true;
        noteParts.push(
          bodyRes.cappedFiles > 0
            ? `capped at ${perFileCap} matches/file in ${bodyRes.cappedFiles} file(s); narrow --path or raise --limit`
            : `capped at raw match limit; narrow --path or raise --limit`,
        );
      }
      if (noteParts.length > 0) {
        referencesNote = noteParts.join("; ");
      }

      totalReferences = projected.length;
      references.push(...projected.slice(0, limit));
    }
  }

  // 5. Trigram fuzzy fallback ONLY when neither exact defs nor literal body refs matched
  if (!hasExactDef && references.length === 0 && byId.size < 8) {
    for (const hit of store.searchTrigrams(query, { asOfTx: txId, pathPrefix, kind, limit: 25 })) {
      add(hit.symbol, 4, "trigram", hit.ratio);
    }
  }

  // Deterministic ranking: tier -> query term coverage -> lexical rank -> path depth hint -> pagerank -> id
  const queryTerms = tokenize(query);
  let candidates = [...byId.values()];

  if (!hasExactDef && references.length > 0 && queryTerms.length > 0) {
    const minCov = queryTerms.length === 1 ? 1 : Math.min(queryTerms.length, 3);
    candidates = candidates.filter((c) => c.tier <= 2 || termCoverage(c.sym, queryTerms) >= minCov);
  }

  const ranked = candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier >= 3) {
      const covA = termCoverage(a.sym, queryTerms);
      const covB = termCoverage(b.sym, queryTerms);
      if (covA !== covB) return covB - covA;
      if (a.rank !== b.rank) return b.rank - a.rank;
    }
    const depthA = a.sym.path.split("/").length;
    const depthB = b.sym.path.split("/").length;
    if (a.tier <= 2 && depthA !== depthB) return depthA - depthB;
    if (a.sym.pagerank !== b.sym.pagerank) return b.sym.pagerank - a.sym.pagerank;
    return a.sym.id.localeCompare(b.sym.id);
  });

  const topDefs = ranked.slice(0, limit);
  const edgeCounts = store.getEdgeCounts(
    topDefs.map((d) => d.sym.id),
    txId,
  );

  let notesByTarget = opts.notesByTarget;
  if (!notesByTarget) {
    notesByTarget = new Map<string, ResolvedNote[]>();
    for (const n of store.listResolvedNotes({ pathPrefix, asOfTx: txId })) {
      const list = notesByTarget.get(n.targetId) ?? [];
      list.push(n);
      notesByTarget.set(n.targetId, list);
    }
  }

  const definitions: LocatedDefinition[] = topDefs.map(({ sym, reason }) => {
    const counts = edgeCounts.get(sym.id) ?? { incoming: 0, outgoing: 0 };
    return {
      id: sym.id,
      path: sym.path,
      name: sym.name,
      kind: sym.kind,
      lineStart: sym.lineStart,
      lineEnd: sym.lineEnd,
      signature: sym.signature,
      doc: sym.doc,
      matchReason: reason,
      incoming: counts.incoming,
      outgoing: counts.outgoing,
      notes: notesByTarget!.get(sym.id) ?? [],
    };
  });

  const out: LocateOutput = {
    txId,
    query,
    definitions,
    totalDefinitions: ranked.length,
    references,
    totalReferences,
  };
  if (referencesIncomplete) {
    out.referencesIncomplete = true;
    if (skippedStaleFiles > 0) out.skippedStaleFiles = skippedStaleFiles;
    if (referencesNote) out.referencesNote = referencesNote;
  }
  return out;
}

export function queryLocate(
  store: CodeMeshStore,
  sync: SyncEngine,
  projectRoot: string,
  input: LocateInput,
): LocateOutput {
  const isPinned = input.asOfTx !== undefined;
  const txId = isPinned ? input.asOfTx! : sync.ensureSynced();
  const headTx = store.getHeadTx();
  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const pathPrefix = input.path ? input.path.replace(/^(\.\/)+/, "").replace(/\/+$/, "") : undefined;
  const limit = Math.max(1, Math.min(30, input.limit ?? 12));
  const includeRefs = input.includeReferences ?? true;

  // Normalize single `query` and/or batched `queries` (max 8)
  const rawList: string[] = [];
  if (input.queries && input.queries.length > 0) {
    for (const q of input.queries) {
      const trimmed = q.trim();
      if (trimmed) rawList.push(trimmed);
    }
  }
  if (input.query && input.query.trim()) {
    const trimmed = input.query.trim();
    if (!rawList.includes(trimmed)) rawList.unshift(trimmed);
  }
  const uniqueQueries = [...new Set(rawList)].slice(0, 8);

  if (uniqueQueries.length === 0) {
    return { txId, query: "", definitions: [], totalDefinitions: 0, references: [], totalReferences: 0 };
  }

  // Share snapshot file map, verification cache, and notes across batched queries
  const snapshotFiles = includeRefs
    ? new Map(store.getFiles(txId, pathPrefix).map((f) => [f.path, f]))
    : undefined;
  const verifiedCache = new Map<string, boolean>();
  const notesByTarget = new Map<string, ResolvedNote[]>();
  for (const n of store.listResolvedNotes({ pathPrefix, asOfTx: txId })) {
    const list = notesByTarget.get(n.targetId) ?? [];
    list.push(n);
    notesByTarget.set(n.targetId, list);
  }

  if (uniqueQueries.length === 1) {
    return runSingleLocate(store, projectRoot, txId, isPinned, headTx, uniqueQueries[0], {
      pathPrefix,
      kind: input.kind,
      limit,
      includeRefs,
      snapshotFiles,
      verifiedCache,
      notesByTarget,
    });
  }

  const perQueryLimit = Math.max(1, Math.min(limit, limit <= 2 ? limit : Math.ceil(limit / 2) + 2));
  const batch = uniqueQueries.map((q) =>
    runSingleLocate(store, projectRoot, txId, isPinned, headTx, q, {
      pathPrefix,
      kind: input.kind,
      limit: perQueryLimit,
      includeRefs,
      snapshotFiles,
      verifiedCache,
      notesByTarget,
    }),
  );

  const anyIncomplete = batch.some((b) => b.referencesIncomplete);
  const maxSkipped = Math.max(0, ...batch.map((b) => b.skippedStaleFiles ?? 0));
  const firstNote = batch.find((b) => b.referencesNote)?.referencesNote;

  const out: LocateOutput = {
    txId,
    query: uniqueQueries.join(" | "),
    definitions: batch.flatMap((b) => b.definitions),
    totalDefinitions: batch.reduce((s, b) => s + b.totalDefinitions, 0),
    references: batch.flatMap((b) => b.references),
    totalReferences: batch.reduce((s, b) => s + b.totalReferences, 0),
    batch,
  };
  if (anyIncomplete) {
    out.referencesIncomplete = true;
    if (maxSkipped > 0) out.skippedStaleFiles = maxSkipped;
    if (firstNote) out.referencesNote = firstNote;
  }
  return out;
}
