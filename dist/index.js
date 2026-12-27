#!/usr/bin/env node
/**
 * Codemesh v2 MCP Server entrypoint (stdio transport).
 *
 * Uses `CODEMESH_PROJECT_ROOT` (falling back to `process.cwd()`).
 * Opens `.codemesh/codemesh.db` in WAL mode and connects over stdio.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CodeMeshEngine } from "./engine/index.js";
import { createServer } from "./server.js";
async function main() {
    const projectRoot = process.env.CODEMESH_PROJECT_ROOT || process.cwd();
    const engine = new CodeMeshEngine({ projectRoot });
    const server = createServer(engine);
    const transport = new StdioServerTransport();
    const cleanup = () => {
        try {
            engine.close();
        }
        catch {
            // ignore close errors during shutdown
        }
    };
    process.on("SIGINT", () => {
        cleanup();
        process.exit(0);
    });
    process.on("SIGTERM", () => {
        cleanup();
        process.exit(0);
    });
    await server.connect(transport);
}
main().catch((err) => {
    process.stderr.write(`codemesh mcp fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
});
export { CodeMeshEngine } from "./engine/index.js";
export { createServer } from "./server.js";
//# sourceMappingURL=index.js.map