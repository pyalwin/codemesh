/**
 * Codemesh v2 MCP Server — Thin stdio adapter exposing 6 orthogonal MVCC
 * Navigation Memory tools with minimal per-turn schema overhead.
 *
 * Designed as pure navigation memory: tells coding agents WHICH file and
 * EXACT `Lstart-Lend` to read via their native `Read`/`Edit` tools, and
 * tracks exact MVCC deltas (`MODIFIED` vs `MOVED`) across edits and sessions.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CodeMeshEngine } from "./engine/index.js";
export declare function createServer(engine: CodeMeshEngine): McpServer;
