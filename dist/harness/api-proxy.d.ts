/**
 * Zero-dependency transparent HTTP API reverse proxy (v2.6.0).
 *
 * Sits transparently between an unmodified coding CLI (`ANTHROPIC_BASE_URL` or
 * `OPENAI_BASE_URL`) and the upstream model provider:
 *   1. Tail-only tool-result compression (`obs-XXXX` + optional failure source
 *      linking) memoized in SQLite `proxy_rewrites` so earlier turns stay
 *      byte-identical across requests and never bust prompt-prefix caching.
 *   2. Exact duplicate read deduplication for repeated `>= 1500 B` payloads.
 *   3. Cache-safe zero-LLM automatic context injection (`selectContext`) keyed on
 *      the first user message hash so turns 2..N replay the exact same block.
 *   4. Pass-through SSE streaming with passive usage sniffing and live
 *      `evaluateCompaction` telemetry exposed on `GET /_codemesh/stats`.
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
export declare function looksLikeCommandOrTestLog(text: string): boolean;
export declare function transformProxyRequest(engine: CodeMeshEngine, provider: ProxyProvider, sessionId: string, body: Record<string, unknown>, options: {
    autoSelect?: boolean;
    autoSelectBudget?: number;
    minCompressBytes?: number;
}, stats: ProxyStats): Record<string, unknown>;
export declare function createCodemeshProxyServer(engine: CodeMeshEngine, options: ProxyOptions): {
    start: () => Promise<RunningProxy>;
};
