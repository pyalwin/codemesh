/**
 * Codemesh v2 MCP Server — Thin stdio adapter exposing 6 orthogonal MVCC
 * navigation tools with ultra-lean schemas to minimize per-turn prefix overhead.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CodeMeshEngine } from "./engine/index.js";
import {
  formatAtlas,
  formatGraph,
  formatInvestigate,
  formatLocate,
  formatNotesList,
  formatOutline,
  formatPinResult,
  formatTxDiff,
  formatTxStatus,
} from "./format/compact-text.js";

function text(content: string) {
  return { content: [{ type: "text" as const, text: content }] };
}

export function createServer(engine: CodeMeshEngine): McpServer {
  const server = new McpServer({
    name: "codemesh",
    version: "2.6.0",
  });

  // 1. Macro topology
  server.tool(
    "codemesh_atlas",
    "Repo/dir map: modules, hubs, top symbol spans, imports, co-changes.",
    {
      path: z.string().optional(),
      depth: z.number().int().min(1).max(4).optional(),
      asOfTx: z.number().int().min(1).optional(),
      sessionId: z.string().optional(),
      maxBytes: z.number().int().min(512).max(131072).optional(),
    },
    async (args) => text(formatAtlas(engine.atlas(args), args.maxBytes)),
  );

  // 2. Unified multi-index locator (supports batching up to 8 queries in one call)
  server.tool(
    "codemesh_locate",
    "Find symbol defs & body refs (exact/FTS5/trigram/text) with enclosing file:Lstart-Lend. Prefer `queries` array to batch multiple lookups in 1 turn.",
    {
      query: z.string().min(1).optional().describe("Single symbol, path:Symbol, concept, or literal"),
      queries: z.array(z.string().min(1)).min(1).max(8).optional().describe("Batch up to 8 queries in 1 call"),
      path: z.string().optional(),
      kind: z
        .enum(["class", "interface", "struct", "enum", "function", "method", "type", "const", "variable"])
        .optional(),
      limit: z.number().int().min(1).max(30).optional(),
      includeReferences: z.boolean().optional(),
      asOfTx: z.number().int().min(1).optional(),
      sessionId: z.string().optional(),
      maxBytes: z.number().int().min(512).max(131072).optional(),
    },
    async (args) => {
      if (!args.query && (!args.queries || args.queries.length === 0)) {
        throw new Error("Provide `query` or `queries`");
      }
      return text(formatLocate(engine.locate(args), args.maxBytes));
    },
  );

  // 3. Lossless AST outlines (CAS-backed)
  server.tool(
    "codemesh_outline",
    "AST skeleton for 1-8 files or path:Symbol targets with exact Lstart-Lend; `sinceTx` short-circuits unchanged files.",
    {
      targets: z.array(z.string().min(1)).min(1).max(8),
      sinceTx: z.number().int().min(1).optional(),
      asOfTx: z.number().int().min(1).optional(),
      sessionId: z.string().optional(),
      maxBytes: z.number().int().min(512).max(131072).optional(),
    },
    async (args) => text(formatOutline(engine.outline(args), args.maxBytes)),
  );

  // 4. Multi-hop relational dependency & call flow (clamps depth > 3 instead of erroring)
  server.tool(
    "codemesh_graph",
    "Callers, callees (with callsites & conditions), imports, extends, and co-changes (depth clamped to max 3; production-first, non-expanding inferred).",
    {
      target: z.string().min(1),
      direction: z.enum(["out", "in", "both"]).optional(),
      depth: z.number().int().min(1).optional(),
      edgeTypes: z.array(z.enum(["imports", "extends", "calls", "co_changes"])).optional(),
      includeTests: z.boolean().optional(),
      expandInferred: z.boolean().optional(),
      asOfTx: z.number().int().min(1).optional(),
      sessionId: z.string().optional(),
      maxBytes: z.number().int().min(512).max(131072).optional(),
    },
    async (args) => text(formatGraph(engine.graph(args), args.maxBytes)),
  );

  // 5. Source-backed, session-deduplicated behavioral investigation (supports 1-6 targets)
  server.tool(
    "codemesh_investigate",
    "One-shot source-backed dossier (1-6 targets): numbered source + incremental metadata deduplication per session, resolved deps with callsites & conditions, relevant tests, and explicitly unresolved calls.",
    {
      target: z.string().min(1).optional(),
      targets: z.array(z.string().min(1)).min(1).max(6).optional(),
      intent: z.enum(["modify", "understand", "debug"]).optional(),
      budget: z.number().int().min(512).max(65536).optional(),
      depth: z.number().int().min(1).max(2).optional(),
      includeSource: z.boolean().optional(),
      expandClass: z.boolean().optional(),
      asOfTx: z.number().int().min(1).optional(),
      sessionId: z.string().optional(),
    },
    async (args) => {
      if (!args.target && (!args.targets || args.targets.length === 0)) {
        throw new Error("Provide `target` or `targets`");
      }
      return text(formatInvestigate(engine.investigate(args), args.budget));
    },
  );

  // 5. MVCC transaction status & structural delta
  server.tool(
    "codemesh_tx",
    "MVCC tx status or structural diff (MODIFIED bodies with inline preview vs MOVED line shifts).",
    {
      action: z.enum(["status", "diff"]),
      sinceTx: z.number().int().min(0).optional(),
      toTx: z.number().int().min(1).optional(),
      path: z.string().optional(),
      includeBody: z.boolean().optional(),
      sessionId: z.string().optional(),
      maxBytes: z.number().int().min(512).max(131072).optional(),
    },
    async (args) => {
      if (args.action === "status") {
        return text(formatTxStatus(engine.txStatus(args.sessionId), args.maxBytes));
      }
      return text(formatTxDiff(engine.txDiff(args), args.maxBytes));
    },
  );

  // 6. Content-addressed verified memory notes
  server.tool(
    "codemesh_memory",
    "Pin or list hash-bound invariants on files/symbols with automatic MVCC freshness.",
    {
      action: z.enum(["pin", "list"]),
      target: z.string().optional(),
      note: z.string().optional(),
      status: z.enum(["verified", "hypothesis"]).optional(),
      path: z.string().optional(),
      asOfTx: z.number().int().min(1).optional(),
      maxBytes: z.number().int().min(512).max(131072).optional(),
    },
    async (args) => {
      if (args.action === "pin") {
        if (!args.target || !args.note) {
          throw new Error("target and note are required for action='pin'");
        }
        return text(formatPinResult(engine.pin({ target: args.target, note: args.note, status: args.status })));
      }
      return text(formatNotesList(engine.notes({ target: args.target, path: args.path, asOfTx: args.asOfTx }), args.maxBytes));
    },
  );

  return server;
}
