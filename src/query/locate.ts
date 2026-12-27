/**
 * `codemesh_locate` — Multi-index unified locator (Exact B-Tree + FTS5 + Trigram +
 * Span-Projected Body Search).
 *
 * Eliminates the v1 blind spot where symbol-only search missed body text, error
 * strings, attributes, or dynamic receiver calls. Separates Definitions from
 * References and projects every raw body hit onto its enclosing indexed symbol.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ResolvedNote, SymbolKind, TxSymbol } from "../engine/types.js";

export interface LocateInput {
  query: string;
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

function searchBodyLines(
  projectRoot: string,
  query: string,
  indexedPaths: Set<string>,
  pathPrefix?: string,
  maxRawHits = 80,
): Array<{ path: string; line: number; text: string }> {
  const cleanQuery = query.trim();
  if (cleanQuery.length < 2) return [];

  // Prefer ripgrep (`rg --fixed-strings --line-number --no-heading`) for speed
  try {
    const target = pathPrefix ? join(projectRoot, pathPrefix) : projectRoot;
    const stdout = execFileSync(
      "rg",
      [
        "--fixed-strings",
        "--line-number",
        "--no-heading",
        "--color=never",
        "--max-count=10",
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
    for (const rawLine of stdout.split("\n")) {
      if (!rawLine) continue;
      // rg format: <path>:<line>:<text> (or <line>:<text> if target was a single file)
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
      hits.push({ path: relPath, line: lineNum, text: text.slice(0, 140) });
      if (hits.length >= maxRawHits) break;
    }
    return hits;
  } catch (err: unknown) {
    // rg exits 1 when no matches found — that's not an error
    const status = (err as { status?: number })?.status;
    if (status === 1) return [];
  }

  // Pure-JS streaming fallback if `rg` is unavailable
  const hits: Array<{ path: string; line: number; text: string }> = [];
  const lowerQ = cleanQuery.toLowerCase();
  for (const relPath of indexedPaths) {
    if (pathPrefix && relPath !== pathPrefix && !relPath.startsWith(`${pathPrefix}/`)) continue;
    try {
      const lines = readFileSync(join(projectRoot, relPath), "utf-8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(lowerQ)) {
          hits.push({ path: relPath, line: i + 1, text: lines[i].trim().slice(0, 140) });
          if (hits.length >= maxRawHits) return hits;
        }
      }
    } catch {
      continue;
    }
  }
  return hits;
}

export function queryLocate(
  store: CodeMeshStore,
  sync: SyncEngine,
  projectRoot: string,
  input: LocateInput,
): LocateOutput {
  const txId = input.asOfTx !== undefined ? input.asOfTx : sync.ensureSynced();
  if (input.sessionId) store.touchSession(input.sessionId, txId);

  const query = input.query.trim();
  const limit = Math.max(1, Math.min(30, input.limit ?? 12));
  const pathPrefix = input.path ? input.path.replace(/^(\.\/)+/, "").replace(/\/+$/, "") : undefined;
  const includeRefs = input.includeReferences ?? true;

  if (!query) {
    return { txId, query, definitions: [], totalDefinitions: 0, references: [], totalReferences: 0 };
  }

  type Candidate = { sym: TxSymbol; tier: number; reason: LocatedDefinition["matchReason"]; rank: number };
  const byId = new Map<string, Candidate>();

  const add = (sym: TxSymbol, tier: number, reason: LocatedDefinition["matchReason"], rank: number): void => {
    if (input.kind && sym.kind !== input.kind) return;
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
  for (const s of store.getSymbols({ asOfTx: txId, pathPrefix, name: query, kind: input.kind })) {
    add(s, 1, "exact_name", Number.POSITIVE_INFINITY);
  }
  if (!/[.\s/:]/.test(query)) {
    for (const s of store.getSymbols({ asOfTx: txId, pathPrefix, leafName: query, kind: input.kind })) {
      add(s, s.name === query ? 1 : 2, s.name === query ? "exact_name" : "exact_leaf", Number.POSITIVE_INFINITY);
    }
  }

  // 3. FTS5 lexical search
  const hasExactDef = [...byId.values()].some((c) => c.tier <= 2);
  if (!hasExactDef) {
    for (const hit of store.searchFts(query, { asOfTx: txId, pathPrefix, kind: input.kind, limit: 40 })) {
      add(hit.symbol, 3, "fts", hit.rank);
    }
  }

  // 4. Span-projected body references (computed before trigram fallback so exact literal hits suppress noisy fuzzy padding)
  const references: LocatedReference[] = [];
  let totalReferences = 0;

  if (includeRefs && (input.asOfTx === undefined || input.asOfTx === store.getHeadTx())) {
    const exactDefLines = new Set(
      [...byId.values()].filter((c) => c.tier <= 2).map((c) => `${c.sym.path}:${c.sym.lineStart}`),
    );
    const liveFiles = new Set(store.getFiles(txId, pathPrefix).map((f) => f.path));
    const rawHits = searchBodyLines(projectRoot, query, liveFiles, pathPrefix, 60);

    const seenEnclosing = new Set<string>();
    const projected: LocatedReference[] = [];
    for (const hit of rawHits) {
      if (exactDefLines.has(`${hit.path}:${hit.line}`)) continue;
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
    totalReferences = projected.length;
    references.push(...projected.slice(0, limit));
  }

  // 5. Trigram fuzzy fallback ONLY when neither exact defs nor literal body refs matched
  if (!hasExactDef && references.length === 0 && byId.size < 8) {
    for (const hit of store.searchTrigrams(query, { asOfTx: txId, pathPrefix, kind: input.kind, limit: 25 })) {
      add(hit.symbol, 4, "trigram", hit.ratio);
    }
  }

  // Deterministic ranking: tier -> query term coverage -> lexical rank -> path depth hint -> pagerank -> id
  const queryTerms = tokenize(query);
  let candidates = [...byId.values()];

  // When a body literal hit directly (e.g. error string or enum variant) with no exact symbol match,
  // drop weak partial FTS matches that don't cover all query terms.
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
  const allNotes = store.listResolvedNotes({ pathPrefix, asOfTx: txId });
  const notesByTarget = new Map<string, ResolvedNote[]>();
  for (const n of allNotes) {
    const list = notesByTarget.get(n.targetId) ?? [];
    list.push(n);
    notesByTarget.set(n.targetId, list);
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
      notes: notesByTarget.get(sym.id) ?? [],
    };
  });

  return {
    txId,
    query,
    definitions,
    totalDefinitions: ranked.length,
    references,
    totalReferences,
  };
}
