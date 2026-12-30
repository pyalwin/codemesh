/**
 * `codemesh read` & `codemesh session record-read` — Cross-tool, session-deduplicated
 * source reading backed by the shared MVCC `read_ledger`.
 *
 * Bridges shell-based coding agents (e.g. Codex CLI using `cat`/`sed`) into the same
 * read ledger used by `codemesh investigate` and the Claude/Antigravity Read hook:
 * - Reading `runner.py` or `main.py:250-400` via `codemesh read --session s1` records
 *   exact delivered ranges in `read_ledger` so subsequent `codemesh read` or
 *   `codemesh investigate --session s1` calls skip already-delivered lines cleanly.
 * - `codemesh session record-read` registers ranges read via external `cat`/`sed`.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
export interface ReadInput {
    /** 1-8 targets: `path`, `path:Lstart-Lend`, `path:start-end`, or `path:Symbol`. */
    targets: string[];
    sessionId?: string;
    asOfTx?: number;
    maxBytes?: number;
}
export interface ReadEntry {
    target: string;
    status: "fresh" | "partial_in_session" | "unchanged_in_session" | "modified_since_session" | "not_found" | "unavailable";
    path?: string;
    symbolName?: string;
    lineStart?: number;
    lineEnd?: number;
    totalLines?: number;
    fileHash?: string;
    previousTxId?: number;
    alreadyDeliveredRanges?: Array<[number, number]>;
    deliveredRanges?: Array<[number, number]>;
    remainingRanges?: Array<[number, number]>;
    lines?: Array<{
        line: number;
        text: string;
    }>;
    truncatedLines?: number;
    note?: string;
}
export interface ReadOutput {
    txId: number;
    sessionId?: string;
    entries: ReadEntry[];
}
export interface RecordReadInput {
    targets: string[];
    sessionId: string;
}
export interface RecordReadOutput {
    txId: number;
    sessionId: string;
    recorded: Array<{
        target: string;
        path: string;
        lineStart: number;
        lineEnd: number;
        status: "recorded" | "not_found";
    }>;
}
interface ParsedReadSpec {
    raw: string;
    path: string;
    lineStart?: number;
    lineEnd?: number;
    symbolFilter?: string;
}
export declare function parseReadSpec(raw: string): ParsedReadSpec;
export declare function queryRead(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, input: ReadInput): ReadOutput;
export declare function recordExternalRead(store: CodeMeshStore, sync: SyncEngine, input: RecordReadInput): RecordReadOutput;
export {};
