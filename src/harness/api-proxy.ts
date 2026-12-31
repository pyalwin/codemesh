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

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CodeMeshEngine } from "../engine/index.js";
import {
  evaluateCompaction,
  type CachePricingPreset,
  type CompactionDecision,
} from "../context/compaction-policy.js";
import { formatSelectedContext, linkFailureContext, selectContext } from "../context/selector.js";

const DEFAULT_MIN_COMPRESS_BYTES = 1500;
const DEFAULT_AUTO_SELECT_BUDGET = 3500;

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

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf-8").digest("hex");
}

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf-8");
}

export function looksLikeCommandOrTestLog(text: string): boolean {
  if (
    /={3,}\s+.*?\b(?:passed|failed|errors?|skipped)\b.*?\s+in\s+[\d.]+s/i.test(text) ||
    /(?:^|\n)(?:\d+\s+(?:passed|failed|errors?|skipped|xfailed)(?:,\s+)?)+ in [\d.]+s/i.test(text) ||
    /^(?:FAILED|ERROR)\s+\S+::\S+/m.test(text) ||
    /^\s*---\s+(?:PASS|FAIL):\s+\S+/m.test(text) ||
    /test result:\s+(?:ok|FAILED)\.\s+\d+\s+passed/i.test(text) ||
    /^\s*Test Files\s+\d+/m.test(text) ||
    /error TS\d+:/m.test(text) ||
    /^error\[E\d+\]:/m.test(text) ||
    /Traceback \(most recent call last\):/m.test(text)
  ) {
    return true;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length >= 60 && /\b(PASS|FAIL|ERROR|AssertionError|ok\s+\S+)\b/.test(text)) {
    return true;
  }
  return false;
}

function deriveSessionId(
  options: ProxyOptions,
  reqHeaders: IncomingMessage["headers"],
  body: Record<string, unknown>,
): string {
  if (options.sessionId) return options.sessionId;
  const hdr = reqHeaders["x-codemesh-session"];
  if (typeof hdr === "string" && hdr.trim()) return hdr.trim();
  const seedParts: string[] = [options.provider];
  if (typeof body.system === "string") seedParts.push(body.system.slice(0, 512));
  else if (Array.isArray(body.system)) seedParts.push(JSON.stringify(body.system).slice(0, 512));
  if (typeof body.instructions === "string") seedParts.push(body.instructions.slice(0, 512));
  const msgs = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : [];
  if (msgs.length > 0) seedParts.push(JSON.stringify(msgs[0]).slice(0, 512));
  return `proxy-${sha256(seedParts.join("|")).slice(0, 12)}`;
}

function extractTextFromAnthropicContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
        const t = (part as Record<string, unknown>).text;
        if (typeof t === "string") texts.push(t);
        else return null;
      } else {
        return null; // Preserve multimodal/non-text blocks untouched
      }
    }
    return texts.join("\n");
  }
  return null;
}

function replaceAnthropicContentText(block: Record<string, unknown>, newText: string): void {
  if (typeof block.content === "string") {
    block.content = newText;
  } else if (Array.isArray(block.content)) {
    block.content = [{ type: "text", text: newText }];
  }
}

function rewriteSingleToolText(
  engine: CodeMeshEngine,
  sessionId: string,
  rewriteKey: string,
  rawText: string,
  minCompressBytes: number,
  liveContentHashes: Set<string>,
  stats: ProxyStats,
): string | null {
  const rawBytes = utf8Bytes(rawText);
  const contentHash = sha256(rawText);
  stats.toolResultsSeen += 1;
  stats.rawBytesIntercepted += rawBytes;

  const memo = engine.store.getProxyRewrite(sessionId, rewriteKey);
  if (memo) {
    if (memo.rewrittenText !== null) {
      if (memo.obsId !== null) {
        stats.rewrittenBytesSent += memo.rewrittenBytes;
        stats.toolResultsCompressed += 1;
        return memo.rewrittenText;
      }
      // Duplicate-read notice: only replay if the earlier verbatim copy is still live in this request
      if (liveContentHashes.has(contentHash)) {
        stats.rewrittenBytesSent += memo.rewrittenBytes;
        stats.duplicateReadsDeduped += 1;
        return memo.rewrittenText;
      }
      // Earlier verbatim copy was compacted away by the client -> deliver verbatim now
      liveContentHashes.add(contentHash);
      stats.rewrittenBytesSent += rawBytes;
      return null;
    }
    liveContentHashes.add(contentHash);
    stats.rewrittenBytesSent += rawBytes;
    return null;
  }

  // 1. Exact duplicate large payload still present earlier in this request
  if (rawBytes >= minCompressBytes && liveContentHashes.has(contentHash)) {
    const notice = `[codemesh proxy: duplicate read (${rawBytes}B) — byte-identical content already delivered in this session]`;
    const nb = utf8Bytes(notice);
    engine.store.putProxyRewrite({
      sessionId,
      rewriteKey,
      rewrittenText: notice,
      obsId: null,
      rawBytes,
      rewrittenBytes: nb,
    });
    stats.duplicateReadsDeduped += 1;
    stats.rewrittenBytesSent += nb;
    return notice;
  }

  // 2. Compress verbose test/build/command logs via deterministic obs archive
  if (rawBytes >= minCompressBytes && looksLikeCommandOrTestLog(rawText)) {
    const obs = engine.recordObservation(sessionId, { rawText });
    let summary = obs.summaryText;
    if (
      (obs.summaryJson.status === "failed" || obs.summaryJson.status === "error") &&
      obs.summaryJson.failureGroups.length > 0
    ) {
      try {
        const linked = linkFailureContext(
          engine.store,
          engine.syncEngine,
          engine.projectRoot,
          obs.summaryJson.failureGroups,
          1000,
        );
        if (linked) summary += "\n\n" + linked;
      } catch {
        // Fail open on source linking
      }
    }
    const sb = utf8Bytes(summary);
    if (sb < rawBytes * 0.75) {
      engine.store.putProxyRewrite({
        sessionId,
        rewriteKey,
        rewrittenText: summary,
        obsId: obs.obsId,
        rawBytes,
        rewrittenBytes: sb,
      });
      stats.toolResultsCompressed += 1;
      stats.rewrittenBytesSent += sb;
      return summary;
    }
  }

  // 3. Explicit identity pass-through memoized so historical turns never mutate retroactively
  engine.store.putProxyRewrite({
    sessionId,
    rewriteKey,
    rewrittenText: null,
    obsId: null,
    rawBytes,
    rewrittenBytes: rawBytes,
  });
  liveContentHashes.add(contentHash);
  stats.rewrittenBytesSent += rawBytes;
  return null;
}

function getOrBuildAutoContext(
  engine: CodeMeshEngine,
  sessionId: string,
  firstUserText: string,
  budget: number,
  stats: ProxyStats,
): string | null {
  if (!firstUserText.trim()) return null;
  if (firstUserText.includes("<codemesh_auto_context>")) return null;
  const key = `auto_ctx:${sha256(firstUserText)}`;
  const memo = engine.store.getProxyRewrite(sessionId, key);
  if (memo) {
    if (memo.rewrittenText) stats.autoSelectionsInjected += 1;
    return memo.rewrittenText;
  }

  // Only inject when the repo actually has indexed files
  const headTx = engine.store.getHeadTx();
  if (headTx === 0 || engine.store.getFiles(headTx).length === 0) {
    engine.store.putProxyRewrite({
      sessionId,
      rewriteKey: key,
      rewrittenText: null,
      obsId: null,
      rawBytes: 0,
      rewrittenBytes: 0,
    });
    return null;
  }

  const sel = selectContext(engine.store, engine.syncEngine, engine.projectRoot, {
    task: firstUserText,
    sessionId,
    budget,
    includeDiff: false,
  });
  if (sel.symbols.length === 0 && sel.testAnchors.length === 0) {
    engine.store.putProxyRewrite({
      sessionId,
      rewriteKey: key,
      rewrittenText: null,
      obsId: null,
      rawBytes: 0,
      rewrittenBytes: 0,
    });
    return null;
  }

  const block = `<codemesh_auto_context>\n${formatSelectedContext(sel, budget)}\n</codemesh_auto_context>`;
  engine.store.putProxyRewrite({
    sessionId,
    rewriteKey: key,
    rewrittenText: block,
    obsId: null,
    rawBytes: 0,
    rewrittenBytes: utf8Bytes(block),
  });
  stats.autoSelectionsInjected += 1;
  return block;
}

export function transformProxyRequest(
  engine: CodeMeshEngine,
  provider: ProxyProvider,
  sessionId: string,
  body: Record<string, unknown>,
  options: { autoSelect?: boolean; autoSelectBudget?: number; minCompressBytes?: number },
  stats: ProxyStats,
): Record<string, unknown> {
  const minCompressBytes = options.minCompressBytes ?? DEFAULT_MIN_COMPRESS_BYTES;
  const autoSelect = options.autoSelect !== false;
  const autoSelectBudget = options.autoSelectBudget ?? DEFAULT_AUTO_SELECT_BUDGET;
  const liveContentHashes = new Set<string>();

  if (provider === "anthropic" && Array.isArray(body.messages)) {
    const messages = body.messages as Array<Record<string, unknown>>;
    let firstUserInjected = false;

    for (const msg of messages) {
      if (msg.role !== "user") continue;
      if (typeof msg.content === "string") {
        if (autoSelect && !firstUserInjected) {
          firstUserInjected = true;
          const ctxBlock = getOrBuildAutoContext(engine, sessionId, msg.content, autoSelectBudget, stats);
          if (ctxBlock) msg.content = `${msg.content}\n\n${ctxBlock}`;
        }
        continue;
      }
      if (!Array.isArray(msg.content)) continue;

      const blocks = msg.content as Array<Record<string, unknown>>;
      if (autoSelect && !firstUserInjected) {
        const textBlocks = blocks.filter(
          (b): b is Record<string, unknown> & { text: string } =>
            Boolean(b && b.type === "text" && typeof b.text === "string"),
        );
        const textBlock =
          textBlocks.find((b) => !b.text.trimStart().startsWith("<system-reminder>")) ??
          textBlocks[textBlocks.length - 1];
        if (textBlock) {
          firstUserInjected = true;
          const ctxBlock = getOrBuildAutoContext(engine, sessionId, textBlock.text, autoSelectBudget, stats);
          if (ctxBlock) textBlock.text = `${textBlock.text}\n\n${ctxBlock}`;
        }
      }

      for (const block of blocks) {
        if (!block || block.type !== "tool_result") continue;
        const text = extractTextFromAnthropicContent(block.content);
        if (text === null) continue;
        const key =
          typeof block.tool_use_id === "string" && block.tool_use_id
            ? `tr:${block.tool_use_id}`
            : `tr:${sha256(text)}`;
        const rewritten = rewriteSingleToolText(
          engine,
          sessionId,
          key,
          text,
          minCompressBytes,
          liveContentHashes,
          stats,
        );
        if (rewritten !== null) replaceAnthropicContentText(block, rewritten);
      }
    }
    return body;
  }

  // OpenAI Responses API (`input[]`)
  if (provider === "openai" && Array.isArray(body.input)) {
    const items = body.input as Array<Record<string, unknown>>;
    let firstUserInjected = false;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if (autoSelect && !firstUserInjected && item.role === "user") {
        if (typeof item.content === "string") {
          firstUserInjected = true;
          const ctxBlock = getOrBuildAutoContext(engine, sessionId, item.content, autoSelectBudget, stats);
          if (ctxBlock) item.content = `${item.content}\n\n${ctxBlock}`;
        } else if (Array.isArray(item.content)) {
          const tPart = (item.content as Array<Record<string, unknown>>).find(
            (p) => p && (p.type === "input_text" || p.type === "text") && typeof p.text === "string",
          );
          if (tPart && typeof tPart.text === "string") {
            firstUserInjected = true;
            const ctxBlock = getOrBuildAutoContext(engine, sessionId, tPart.text, autoSelectBudget, stats);
            if (ctxBlock) tPart.text = `${tPart.text}\n\n${ctxBlock}`;
          }
        }
      }

      if (item.type === "function_call_output" && typeof item.output === "string") {
        const key =
          typeof item.call_id === "string" && item.call_id
            ? `fco:${item.call_id}`
            : `fco:${sha256(item.output)}`;
        const rewritten = rewriteSingleToolText(
          engine,
          sessionId,
          key,
          item.output,
          minCompressBytes,
          liveContentHashes,
          stats,
        );
        if (rewritten !== null) item.output = rewritten;
      }
    }
    return body;
  }

  // OpenAI Chat Completions API (`messages[]`)
  if (provider === "openai" && Array.isArray(body.messages)) {
    const msgs = body.messages as Array<Record<string, unknown>>;
    let firstUserInjected = false;
    for (const msg of msgs) {
      if (!msg || typeof msg !== "object") continue;
      if (autoSelect && !firstUserInjected && msg.role === "user" && typeof msg.content === "string") {
        firstUserInjected = true;
        const ctxBlock = getOrBuildAutoContext(engine, sessionId, msg.content, autoSelectBudget, stats);
        if (ctxBlock) msg.content = `${msg.content}\n\n${ctxBlock}`;
      }
      if (msg.role === "tool" && typeof msg.content === "string") {
        const key =
          typeof msg.tool_call_id === "string" && msg.tool_call_id
            ? `tc:${msg.tool_call_id}`
            : `tc:${sha256(msg.content)}`;
        const rewritten = rewriteSingleToolText(
          engine,
          sessionId,
          key,
          msg.content,
          minCompressBytes,
          liveContentHashes,
          stats,
        );
        if (rewritten !== null) msg.content = rewritten;
      }
    }
  }

  return body;
}

interface ReqUsage {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreateTokens: number | null;
  outputTokens: number | null;
  hasAnthropicCacheFields: boolean;
}

function sniffUsageFromJson(obj: Record<string, unknown>, reqUsage: ReqUsage): void {
  const usage =
    (obj.usage as Record<string, unknown> | undefined) ??
    ((obj.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined) ??
    ((obj.response as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined);
  if (!usage || typeof usage !== "object") return;

  if (usage.input_tokens !== undefined && Number.isFinite(Number(usage.input_tokens))) {
    reqUsage.inputTokens = Number(usage.input_tokens);
  } else if (usage.prompt_tokens !== undefined && Number.isFinite(Number(usage.prompt_tokens))) {
    reqUsage.inputTokens = Number(usage.prompt_tokens);
  }

  const inputDetails = usage.input_tokens_details as Record<string, unknown> | undefined;
  const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  if (usage.cache_read_input_tokens !== undefined && Number.isFinite(Number(usage.cache_read_input_tokens))) {
    reqUsage.cacheReadTokens = Number(usage.cache_read_input_tokens);
    reqUsage.hasAnthropicCacheFields = true;
  } else if (inputDetails?.cached_tokens !== undefined && Number.isFinite(Number(inputDetails.cached_tokens))) {
    reqUsage.cacheReadTokens = Number(inputDetails.cached_tokens);
  } else if (promptDetails?.cached_tokens !== undefined && Number.isFinite(Number(promptDetails.cached_tokens))) {
    reqUsage.cacheReadTokens = Number(promptDetails.cached_tokens);
  }

  if (usage.cache_creation_input_tokens !== undefined && Number.isFinite(Number(usage.cache_creation_input_tokens))) {
    reqUsage.cacheCreateTokens = Number(usage.cache_creation_input_tokens);
    reqUsage.hasAnthropicCacheFields = true;
  }

  if (usage.output_tokens !== undefined && Number.isFinite(Number(usage.output_tokens))) {
    reqUsage.outputTokens = Number(usage.output_tokens);
  } else if (usage.completion_tokens !== undefined && Number.isFinite(Number(usage.completion_tokens))) {
    reqUsage.outputTokens = Number(usage.completion_tokens);
  }
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createCodemeshProxyServer(
  engine: CodeMeshEngine,
  options: ProxyOptions,
): { start: () => Promise<RunningProxy> } {
  const upstreamBase = options.upstreamBaseUrl.replace(/\/+$/, "");
  const pricing: CachePricingPreset =
    options.pricing ?? (options.provider === "openai" ? "openai" : "anthropic_5m");
  let firstRequestInputTokens: number | null = null;

  const stats: ProxyStats = {
    provider: options.provider,
    upstreamBaseUrl: upstreamBase,
    requests: 0,
    toolResultsSeen: 0,
    toolResultsCompressed: 0,
    duplicateReadsDeduped: 0,
    autoSelectionsInjected: 0,
    rawBytesIntercepted: 0,
    rewrittenBytesSent: 0,
    bytesSaved: 0,
    lastUsage: null,
    lastCompactionDecision: null,
  };

  const getStats = (): ProxyStats => ({
    ...stats,
    bytesSaved: Math.max(0, stats.rawBytesIntercepted - stats.rewrittenBytesSent),
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const urlPath = req.url ?? "/";

    if (req.method === "GET" && urlPath.startsWith("/_codemesh/stats")) {
      const payload = JSON.stringify(getStats(), null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload, "utf-8"),
      });
      res.end(payload);
      return;
    }

    const rawBody = await readRequestBody(req);
    let forwardBody = rawBody;

    const isRewriteEndpoint =
      req.method === "POST" &&
      (/^\/v1\/messages(\?|$)/.test(urlPath) ||
        /^\/v1\/responses(\?|$)/.test(urlPath) ||
        /^\/v1\/chat\/completions(\?|$)/.test(urlPath));

    if (isRewriteEndpoint && rawBody.length > 0) {
      stats.requests += 1;
      try {
        const parsed = JSON.parse(rawBody.toString("utf-8")) as Record<string, unknown>;
        const sid = deriveSessionId(options, req.headers, parsed);
        const transformed = transformProxyRequest(
          engine,
          options.provider,
          sid,
          parsed,
          {
            autoSelect: options.autoSelect,
            autoSelectBudget: options.autoSelectBudget,
            minCompressBytes: options.minCompressBytes,
          },
          stats,
        );
        forwardBody = Buffer.from(JSON.stringify(transformed), "utf-8");
      } catch {
        // Fail open: forward exact original bytes if JSON parse or transform throws
        forwardBody = rawBody;
      }
    }

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "content-length" ||
        lower === "transfer-encoding" ||
        lower === "connection" ||
        lower === "accept-encoding"
      ) {
        continue;
      }
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    if (forwardBody.length > 0) {
      headers["content-length"] = String(forwardBody.length);
    }

    const targetUrl = `${upstreamBase}${urlPath}`;
    const up = await fetch(targetUrl, {
      method: req.method ?? "GET",
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(forwardBody),
    });

    const respHeaders: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (lower === "content-encoding" || lower === "transfer-encoding" || lower === "content-length") {
        return;
      }
      respHeaders[k] = v;
    });
    res.writeHead(up.status, respHeaders);

    if (!up.body) {
      res.end();
      return;
    }

    const contentType = up.headers.get("content-type") ?? "";
    const isSse = contentType.includes("text/event-stream");
    const reader = up.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const fullChunks: Buffer[] = [];
    const reqUsage: ReqUsage = {
      inputTokens: null,
      cacheReadTokens: null,
      cacheCreateTokens: null,
      outputTokens: null,
      hasAnthropicCacheFields: false,
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        res.write(buf);

        if (isSse) {
          sseBuffer += decoder.decode(buf, { stream: true });
          const lines = sseBuffer.split(/\r?\n/);
          sseBuffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === "[DONE]") continue;
            try {
              sniffUsageFromJson(JSON.parse(jsonStr) as Record<string, unknown>, reqUsage);
            } catch {
              // Ignore non-JSON SSE lines
            }
          }
        } else if (contentType.includes("application/json")) {
          fullChunks.push(buf);
        }
      }
      if (!isSse && fullChunks.length > 0) {
        try {
          const parsed = JSON.parse(Buffer.concat(fullChunks).toString("utf-8")) as Record<string, unknown>;
          sniffUsageFromJson(parsed, reqUsage);
        } catch {
          // Ignore malformed JSON responses
        }
      }

      const inp = reqUsage.inputTokens ?? 0;
      const cr = reqUsage.cacheReadTokens ?? 0;
      const cc = reqUsage.cacheCreateTokens ?? 0;
      const out = reqUsage.outputTokens ?? 0;
      const totalIn = inp + (reqUsage.hasAnthropicCacheFields ? cr + cc : 0);
      if (totalIn > 0 || out > 0) {
        stats.lastUsage = {
          inputTokens: inp,
          cacheReadTokens: cr,
          cacheCreateTokens: cc,
          outputTokens: out,
          totalInputTokens: totalIn,
        };
        if (firstRequestInputTokens === null && totalIn > 0) {
          firstRequestInputTokens = totalIn;
        }
        stats.lastCompactionDecision = evaluateCompaction(
          {
            currentTokens: totalIn,
            estimatedCompactedTokens: Math.max(4000, firstRequestInputTokens ?? 10000),
            epochTurns: stats.requests,
          },
          { pricing },
        );
      }
    } finally {
      res.end();
    }
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        const msg = JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } });
        res.writeHead(502, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(msg) });
        res.end(msg);
      } else {
        res.end();
      }
    });
  });

  return {
    start: () =>
      new Promise<RunningProxy>((resolve, reject) => {
        const host = options.host ?? "127.0.0.1";
        const port = options.port ?? 0;
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const addr = server.address() as AddressInfo;
          const url = `http://${host}:${addr.port}`;
          resolve({
            server,
            host,
            port: addr.port,
            url,
            getStats,
            close: () =>
              new Promise<void>((resClose, rejClose) => {
                server.close((e) => (e ? rejClose(e) : resClose()));
              }),
          });
        });
      }),
  };
}
