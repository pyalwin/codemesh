/**
 * Zero-Overhead MVCC Read-Ledger Harness Hook for Claude Code and Antigravity (`agy`/App/IDE).
 *
 * Sits transparently behind native `Read` / `read_file` with ZERO MCP tool schema tokens
 * and ZERO extra navigation turns:
 *   1. First read of a file/range passes through verbatim and is recorded in `read_ledger`
 *      at `(session_id, path, line_start, line_end, tx_id, file_hash)`.
 *   2. Repeated read of an unchanged span (`>= minLines`) returns a ~150B `[UNCHANGED]` notice
 *      instead of dumping 500-2,000 duplicate lines into context.
 *   3. Post-edit re-read of a previously read file computes the exact MVCC structural delta
 *      (`tx diff` with bounded inline `bodyPreview`) and delivers only the modified symbols +
 *      shift summary instead of re-reading the whole file.
 *   4. `PreCompact` clears the session ledger so post-compaction reads are never falsely
 *      marked as already in context; an immediate retry valve prevents deadlocks.
 *   5. Always fails open (`{}`) on non-indexed files, tiny reads, large refactors, or errors.
 */
import type { CodeMeshEngine } from "../engine/index.js";
export interface HookOptions {
    /** Minimum requested lines before intercepting duplicate/delta reads (default: 25). */
    minLines?: number;
    /** Max UTF-8 bytes for an inline MVCC delta replacement (default: 4096). */
    maxDeltaBytes?: number;
    /** Optional path to compiled `dist/cli.js` enabling transparent `PreToolUse(Bash)` command wrapping. */
    cliBinPath?: string;
}
type HarnessProtocol = "claude" | "agy";
interface NormalizedHookEvent {
    protocol: HarnessProtocol;
    event: "PreToolUse" | "PostToolUse" | "PreCompact" | "other";
    sessionId: string;
    cwd?: string;
    toolName?: string;
    rawPath?: string;
    command?: string;
    reqStart?: number;
    reqEnd?: number;
    /** Actual observed range from PostToolUse (when available, e.g. Claude `tool_response.file`). */
    actualStart?: number;
    actualEnd?: number;
}
export declare function normalizeHookEvent(raw: unknown): NormalizedHookEvent | null;
/**
 * Evaluate a single hook invocation against the MVCC read ledger.
 * Returns the JSON object to print to stdout (`{}` means transparent pass-through).
 */
export declare function handleReadHook(engine: CodeMeshEngine, rawEvent: unknown, options?: HookOptions): Record<string, unknown>;
export {};
