/**
 * Codemesh v2 MCP Server — Thin stdio adapter exposing 6 orthogonal MVCC
 * navigation tools with ultra-lean schemas to minimize per-turn prefix overhead.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CodeMeshEngine } from "./engine/index.js";
export declare function createServer(engine: CodeMeshEngine): McpServer;
