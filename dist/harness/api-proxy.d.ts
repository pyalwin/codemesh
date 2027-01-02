/**
 * Zero-dependency transparent HTTP API reverse proxy (v2.6.0; origin-aware + conversation-aware in v2.6.1).
 *
 * Sits transparently between an unmodified coding CLI (`ANTHROPIC_BASE_URL` or
 * `OPENAI_BASE_URL`) and the upstream model provider:
 *   1. Tail-only tool-result compression (`obs-XXXX` + optional failure source
 *      linking) memoized in SQLite `proxy_rewrites` so earlier turns stay
 *      byte-identical across requests and never bust prompt-prefix caching.
 *      Only results whose originating tool call is a shell/command execution
 *      are eligible; source reads, searches, edits and unattributable results
 *      are always forwarded verbatim.
 *   2. Exact duplicate read deduplication for repeated `>= 1500 B` payloads,
 *      only while the earlier verbatim copy is still present in the request.
 *   3. Cache-safe zero-LLM automatic context injection (`selectContext`). Fresh
 *      conversations (no assistant turn yet) are always built from the current
 *      index head; later turns replay the exact block bound to that
 *      conversation's first assistant turn.
 *   4. Pass-through SSE streaming with passive usage sniffing and live
 *      per-conversation `evaluateCompaction` telemetry (advisory) exposed on
 *      `GET /_codemesh/stats`.
 */
import { type Server } from "node:http";
import type { CodeMeshEngine } from "../engine/index.js";
import { type CachePricingPreset, type CompactionDecision } from "../context/compaction-policy.js";
export type ProxyProvider = "anthropic" | "openai";
export interface ProxyOptions {
    upstreamBaseUrl: string;
    provider: ProxyProvider;
    sessionId?: string;
    autoSelect?: boolean;
    autoSelectBudget?: number;
    minCompressBytes?: number;
    pricing?: CachePricingPreset;
    port?: number;
    host?: string;
}
export interface ProxyStats {
    provider: ProxyProvider;
    upstreamBaseUrl: string;
    requests: number;
    toolResultsSeen: number;
    toolResultsCompressed: number;
    duplicateReadsDeduped: number;
    autoSelectionsInjected: number;
    rawBytesIntercepted: number;
    rewrittenBytesSent: number;
    bytesSaved: number;
    /** Tool results kept verbatim because their originating tool is a source read/search/edit or unknown. */
    sourceResultsPreserved: number;
    /** Fresh conversations (no assistant turn yet) whose auto-context was rebuilt from the current index head. */
    freshConversations: number;
    lastUsage: {
        inputTokens: number;
        cacheReadTokens: number;
        cacheCreateTokens: number;
        outputTokens: number;
        totalInputTokens: number;
    } | null;
    lastCompactionDecision: CompactionDecision | null;
}
export interface RunningProxy {
    server: Server;
    host: string;
    port: number;
    url: string;
    getStats: () => ProxyStats;
    close: () => Promise<void>;
}
/**
 * Content heuristic for verbose test/build/command logs.
 *
 * v2.6.1: this is only ever consulted for tool results whose originating tool
 * call is a shell/command execution (see `classifyToolOrigin`). Source reads are
 * never routed through it, and the weak fallback now requires several
 * line-anchored status markers instead of a bare `PASS`/`FAIL` identifier.
 */
export declare function looksLikeCommandOrTestLog(text: string): boolean;
/**
 * `source`  — file reads / searches / edits / CodeMesh tools: always verbatim
 *             (only exact-duplicate dedup while the earlier copy is live).
 * `command` — shell execution of a non-inspection command: eligible for log
 *             compression.
 * `unknown` — no originating tool call found in the request: verbatim.
 */
export type ToolOriginKind = "source" | "command" | "unknown";
export interface ToolOrigin {
    kind: ToolOriginKind;
    name: string;
    command?: string;
}
/** True when a shell command inspects files or runs preamble-only commands (preserve verbatim). */
export declare function isInspectionCommand(command: string): boolean;
export declare function classifyToolOrigin(name: string, input: unknown): ToolOrigin;
/**
 * A request is a *fresh conversation* when it contains no assistant turn yet.
 * Fresh conversations always get auto-context built from the current index
 * head; later turns of the same conversation replay the exact block that was
 * injected on its first turn (bound by a fingerprint of the first assistant
 * turn), so the prompt prefix stays byte-identical and cacheable.
 */
export interface ConversationIdentity {
    fresh: boolean;
    /** Fingerprint of the first assistant turn; null for fresh conversations. */
    fingerprint: string | null;
}
/** Stable fingerprint of an assistant turn: tool-call ids when present, else its text. */
export declare function assistantFingerprint(toolCallIds: string[], texts: string[]): string;
/** Pending binding produced by a fresh request, completed once its response reveals the first assistant turn. */
export interface PendingAutoContextBinding {
    sessionId: string;
    firstHash: string;
    text: string | null;
}
export interface TransformMeta {
    conversation?: ConversationIdentity;
    pendingBinding?: PendingAutoContextBinding;
}
/** Bind the auto-context block injected on a conversation's first turn to that conversation's fingerprint. */
export declare function bindAutoContextToConversation(engine: CodeMeshEngine, binding: PendingAutoContextBinding, fingerprint: string): void;
export declare function transformProxyRequest(engine: CodeMeshEngine, provider: ProxyProvider, sessionId: string, body: Record<string, unknown>, options: {
    autoSelect?: boolean;
    autoSelectBudget?: number;
    minCompressBytes?: number;
}, stats: ProxyStats, meta?: TransformMeta): Record<string, unknown>;
export declare function createCodemeshProxyServer(engine: CodeMeshEngine, options: ProxyOptions): {
    start: () => Promise<RunningProxy>;
};
