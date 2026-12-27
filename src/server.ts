/**
 * Codemesh v2 MCP Server — Thin stdio adapter exposing 6 orthogonal MVCC
 * Navigation Memory tools with minimal per-turn schema overhead.
 *
 * Designed as pure navigation memory: tells coding agents WHICH file and
 * EXACT `Lstart-Lend` to read via their native `Read`/`Edit` tools, and
 * tracks exact MVCC deltas (`MODIFIED` vs `MOVED`) across edits and sessions.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CodeMeshEngine } from "./engine/index.js";
import {
  formatAtlas,
  formatGraph,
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
    version: "2.0.0",
  });

  // 1. Macro topology
  server.tool(
    "codemesh_atlas",
    "Canonical MVCC architecture map of the repo or a directory: modules, hub files, top symbols with exact line ranges, inter-module imports, git co-changes, and pinned notes.",
    {
      path: z.string().optional().describe("Optional subdirectory to zoom into"),
      depth: z.number().int().min(1).max(4).optional().describe("Directory grouping depth (default: 2)"),
      asOfTx: z.number().int().min(1).optional().describe("Pin read to a specific MVCC snapshot tx"),
      sessionId: z.string().optional().describe("Optional session ID to track MVCC watermark"),
      maxBytes: z.number().int().min(512).max(131072).optional().describe("Max UTF-8 response bytes (default: 12288)"),
    },
    async (args) => text(formatAtlas(engine.atlas(args), args.maxBytes)),
  );

  // 2. Unified multi-index locator
  server.tool(
    "codemesh_locate",
    "Locate definitions and body references across symbols, FTS5, trigrams, and exact text. Maps every hit to its enclosing symbol and exact file:Lstart-Lend for native Read.",
    {
      query: z.string().min(1).describe("Symbol name, path:Symbol, concept, or literal text/error string"),
      path: z.string().optional().describe("Restrict search to a file or directory"),
      kind: z
        .enum(["class", "interface", "struct", "enum", "function", "method", "type", "const", "variable"])
        .optional()
        .describe("Filter definitions by symbol kind"),
      limit: z.number().int().min(1).max(30).optional().describe("Max definitions & references (default: 12)"),
      includeReferences: z.boolean().optional().describe("Include span-projected body references (default: true)"),
      asOfTx: z.number().int().min(1).optional().describe("Pin read to a specific MVCC snapshot tx"),
      sessionId: z.string().optional().describe("Optional session ID to track MVCC watermark"),
      maxBytes: z.number().int().min(512).max(131072).optional().describe("Max UTF-8 response bytes (default: 12288)"),
    },
    async (args) => text(formatLocate(engine.locate(args), args.maxBytes)),
  );

  // 3. Lossless AST outlines (CAS-backed)
  server.tool(
    "codemesh_outline",
    "Lossless AST skeleton for 1-8 files or classes (imports, signatures, 1-line docs, direct calls, exact Lstart-Lend) so native Read jumps straight to target lines instead of dumping whole files.",
    {
      targets: z
        .array(z.string().min(1))
        .min(1)
        .max(8)
        .describe("File paths (e.g. 'src/a.ts') or class/symbol targets ('src/a.ts:MyClass')"),
      sinceTx: z.number().int().min(1).optional().describe("Short-circuit unchanged files since this MVCC tx"),
      asOfTx: z.number().int().min(1).optional().describe("Pin read to a specific MVCC snapshot tx"),
      sessionId: z.string().optional().describe("Optional session ID to track MVCC watermark"),
      maxBytes: z.number().int().min(512).max(131072).optional().describe("Max UTF-8 response bytes (default: 12288)"),
    },
    async (args) => text(formatOutline(engine.outline(args), args.maxBytes)),
  );

  // 4. Multi-hop relational dependency & call flow
  server.tool(
    "codemesh_graph",
    "Traverse callers, callees, imports, extends/implements, and git co-changes around a file or symbol with resolved/inferred confidence and exact file:Lstart-Lend at every hop.",
    {
      target: z.string().min(1).describe("File path, path:Symbol, symbol ID, or unique symbol name"),
      direction: z.enum(["out", "in", "both"]).optional().describe("Traversal direction (default: both)"),
      depth: z.number().int().min(1).max(3).optional().describe("Max hop depth (default: 2)"),
      edgeTypes: z
        .array(z.enum(["imports", "extends", "calls", "co_changes"]))
        .optional()
        .describe("Filter edge types"),
      asOfTx: z.number().int().min(1).optional().describe("Pin read to a specific MVCC snapshot tx"),
      sessionId: z.string().optional().describe("Optional session ID to track MVCC watermark"),
      maxBytes: z.number().int().min(512).max(131072).optional().describe("Max UTF-8 response bytes (default: 12288)"),
    },
    async (args) => text(formatGraph(engine.graph(args), args.maxBytes)),
  );

  // 5. MVCC transaction status & structural delta
  server.tool(
    "codemesh_tx",
    "MVCC snapshot status or structural diff between transactions: distinguishes MODIFIED bodies (re-read) from MOVED line shifts (body unchanged, skip re-read).",
    {
      action: z.enum(["status", "diff"]).describe("'status' for current HEAD/history; 'diff' for structural delta"),
      sinceTx: z.number().int().min(0).optional().describe("Baseline MVCC tx for 'diff' (defaults to session watermark or HEAD-1)"),
      toTx: z.number().int().min(1).optional().describe("Target MVCC tx for 'diff' (defaults to live HEAD)"),
      path: z.string().optional().describe("Restrict 'diff' to a file or directory"),
      sessionId: z.string().optional().describe("Session ID for automatic watermark tracking"),
      maxBytes: z.number().int().min(512).max(131072).optional().describe("Max UTF-8 response bytes (default: 12288)"),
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
    "Pin or list concise invariants bound to a file or symbol's content hash. Survives line moves & rollbacks via MVCC and auto-surfaces inside atlas/locate/outline/graph.",
    {
      action: z.enum(["pin", "list"]).describe("'pin' to attach a verified note; 'list' to view notes with freshness"),
      target: z.string().optional().describe("File path, path:Symbol, symbol ID, or unique symbol name (required for 'pin')"),
      note: z.string().optional().describe("Concise invariant or architectural note (required for 'pin')"),
      status: z.enum(["verified", "hypothesis"]).optional().describe("Confidence label (default: verified)"),
      path: z.string().optional().describe("Filter 'list' to a file or directory"),
      asOfTx: z.number().int().min(1).optional().describe("Evaluate freshness at a specific MVCC tx"),
      maxBytes: z.number().int().min(512).max(131072).optional().describe("Max UTF-8 response bytes (default: 12288)"),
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
