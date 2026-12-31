/**
 * Transparent command wrapper & PATH shims (v2.6.0).
 *
 * Intercepts verbose test/build commands (pytest, go test, cargo, vitest, jest, tsc)
 * without modifying the coding agent:
 *   - Small passing outputs pass through verbatim.
 *   - Large or failing outputs are archived in SQLite (`obs-XXXX`), compressed
 *     deterministically with zero LLM calls, and linked to failing source spans
 *     via `linkFailureContext` when indexed.
 *   - Exit codes are preserved identically.
 */
import type { CodeMeshEngine } from "../engine/index.js";
export interface WrapOptions {
    command: string[];
    sessionId: string;
    maxSummaryBytes?: number;
    minBytes?: number;
    minLines?: number;
    maxBuffer?: number;
}
export interface WrapResult {
    exitCode: number;
    output: string;
    compressed: boolean;
    obsId?: string;
    rawBytes: number;
    summaryBytes: number;
}
export declare function isWrappableCommand(command: string): boolean;
/**
 * Recognize simple read-only shell commands (`cat`, `sed -n 'S,Ep'`, `head -n N`)
 * so `PostToolUse(Bash)` can register external reads in the MVCC `read_ledger`.
 */
export declare function extractShellReadTarget(command: string): {
    path: string;
    lineStart?: number;
    lineEnd?: number;
} | null;
export declare function runWrappedCommand(engine: CodeMeshEngine, opts: WrapOptions): WrapResult;
export declare function installShims(binDir: string, cliJsPath: string): string[];
