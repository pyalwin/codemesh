#!/usr/bin/env node
/**
 * Codemesh v2 MCP Server entrypoint (stdio transport).
 *
 * Uses `CODEMESH_PROJECT_ROOT` (falling back to `process.cwd()`).
 * Opens `.codemesh/codemesh.db` in WAL mode and connects over stdio.
 */
export { CodeMeshEngine } from "./engine/index.js";
export { createServer } from "./server.js";
