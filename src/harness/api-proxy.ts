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

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf-8").digest("hex");
}

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf-8");
}

/**
 * Content heuristic for verbose test/build/command logs.
 *
 * v2.6.1: this is only ever consulted for tool results whose originating tool
 * call is a shell/command execution (see `classifyToolOrigin`). Source reads are
 * never routed through it, and the weak fallback now requires several
 * line-anchored status markers instead of a bare `PASS`/`FAIL` identifier.
 */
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
  if (lines.length >= 60) {
    let statusLines = 0;
    for (const ln of lines) {
      if (/^\s*(?:PASS|FAIL|FAILED|ERROR|ok|not ok|✓|✗|×)(?:\s|:|$)/.test(ln)) {
        statusLines += 1;
        if (statusLines >= 3) return true;
      }
    }
  }
  return false;
}

// ─── Tool-origin classification (v2.6.1) ──────────────────────────────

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

const UNKNOWN_ORIGIN: ToolOrigin = { kind: "unknown", name: "" };

const COMMAND_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "shell_command",
  "local_shell",
  "exec_command",
  "exec",
  "run_command",
  "run_terminal_cmd",
  "run_shell_command",
  "execute_command",
  "terminal",
  "container.exec",
  "powershell",
  "command",
]);

/** Commands whose output is file/source inspection text rather than a test/build log. */
const FILE_INSPECTION_COMMANDS = new Set([
  "cat", "bat", "batcat", "head", "tail", "sed", "awk", "nl", "less", "more", "view", "cut",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "fd", "ls", "tree", "stat", "file",
  "wc", "jq", "yq", "xxd", "od", "hexdump", "strings", "diff", "codemesh",
]);
/** Shell preamble / utility commands that can precede a test command or run alone. */
const PREAMBLE_COMMANDS = new Set([
  "cd", "pwd", "echo", "printf", "export", "unset", "set", "true", "false", "which", "type",
  "realpath", "readlink", "mkdir", "touch", "rm", "cp", "mv",
]);
const INSPECTION_GIT_SUBCOMMANDS = new Set(["show", "diff", "blame", "log", "grep", "cat-file", "status", "ls-files"]);
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

function normalizeToolName(name: string): string {
  let n = name.trim().toLowerCase();
  n = n.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");
  n = n.replace(/^functions\./, "");
  return n;
}

function commandFromInput(input: unknown): string | undefined {
  if (typeof input === "string") {
    try {
      return commandFromInput(JSON.parse(input));
    } catch {
      return undefined;
    }
  }
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;
  if (Array.isArray(obj.commands) && obj.commands.every((p) => typeof p === "string")) {
    return (obj.commands as string[]).join(" && ");
  }
  const raw = obj.command ?? obj.cmd ?? obj.CommandLine ?? obj.commandLine ?? obj.script;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.every((p) => typeof p === "string")) {
    const parts = raw as string[];
    // ["bash", "-lc", "<script>"] → "<script>"
    if (parts.length >= 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(parts[0]) && /^-\w*c$/.test(parts[1])) {
      return parts.slice(2).join(" ");
    }
    return parts.join(" ");
  }
  return undefined;
}

/** Split a shell string on `&&`, `||`, `;`, or `\n` outside quotes and backslash escapes. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      if (i + 1 < command.length) cur += command[++i];
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/** Extract the first stage of a pipeline (split on unquoted single `|`). */
function firstPipelineStage(segment: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|" && segment[i + 1] !== "|" && segment[i - 1] !== "|") {
      return segment.slice(0, i).trim();
    }
  }
  return segment.trim();
}

/** Minimal quote-aware tokenizer for extracting a command binary and leading flags. */
function tokenizeCommand(stage: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inTok = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      inTok = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < stage.length) cur += stage[++i];
      inTok = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else cur += ch;
      inTok = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inTok = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inTok) {
        tokens.push(cur);
        cur = "";
        inTok = false;
      }
      continue;
    }
    cur += ch;
    inTok = true;
  }
  if (inTok) tokens.push(cur);
  return tokens;
}

/** Strip leading `VAR=val` assignments and transparent prefixes (`env`, `command`, `time`). */
function stripCommandPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    const base = w.replace(/^.*\//, "");
    if (base === "env") {
      i++;
      while (i < words.length) {
        const arg = words[i];
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-u" || arg === "--unset") {
          i += 2;
          continue;
        }
        if (arg === "-i" || arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "command" || base === "time") {
      i++;
      while (i < words.length && words[i].startsWith("-")) {
        const arg = words[i++];
        if (arg === "--") break;
      }
      continue;
    }
    break;
  }
  return words.slice(i);
}

function findGitSubcommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return args[i + 1];
    if (GIT_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return undefined;
}

/** True when a shell command inspects files or runs preamble-only commands (preserve verbatim). */
export function isInspectionCommand(command: string): boolean {
  const segments = splitShellSegments(command);
  let sawNonPreamble = false;
  for (const seg of segments) {
    const stage = firstPipelineStage(seg);
    const words = stripCommandPrefixes(tokenizeCommand(stage));
    if (words.length === 0) continue;
    const bin = words[0].replace(/^.*\//, "");
    if (bin === "git") {
      const sub = findGitSubcommand(words.slice(1));
      if (sub !== undefined && INSPECTION_GIT_SUBCOMMANDS.has(sub)) return true;
      sawNonPreamble = true;
      continue;
    }
    if (FILE_INSPECTION_COMMANDS.has(bin)) return true;
    if (!PREAMBLE_COMMANDS.has(bin)) sawNonPreamble = true;
  }
  return !sawNonPreamble;
}

export function classifyToolOrigin(name: string, input: unknown): ToolOrigin {
  const n = normalizeToolName(name);
  if (COMMAND_TOOL_NAMES.has(n)) {
    const command = commandFromInput(input);
    if (command === undefined) return { kind: "command", name: n };
    return { kind: isInspectionCommand(command) ? "source" : "command", name: n, command };
  }
  return { kind: "source", name: n };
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
  origin: ToolOrigin = UNKNOWN_ORIGIN,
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
    if (origin.kind !== "command") stats.sourceResultsPreserved += 1;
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

  // 2. Compress verbose test/build/command logs via deterministic obs archive.
  //    Only shell/command output is eligible: source reads, searches, edits and
  //    results with no identifiable originating tool call are preserved verbatim.
  if (origin.kind === "command" && rawBytes >= minCompressBytes && looksLikeCommandOrTestLog(rawText)) {
    const obs = engine.recordObservation(sessionId, { rawText, command: origin.command });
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
  if (origin.kind !== "command") stats.sourceResultsPreserved += 1;
  return null;
}

// ─── Conversation identity for auto-context (v2.6.1) ─────────────────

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
export function assistantFingerprint(toolCallIds: string[], texts: string[]): string {
  if (toolCallIds.length > 0) return `tu:${toolCallIds.join(",")}`;
  return `tx:${sha256(texts.join("\n"))}`;
}

function anthropicAssistantFingerprint(content: unknown): string {
  if (typeof content === "string") return assistantFingerprint([], [content]);
  const ids: string[] = [];
  const texts: string[] = [];
  if (Array.isArray(content)) {
    for (const b of content as Array<Record<string, unknown>>) {
      if (!b || typeof b !== "object") continue;
      if ((b.type === "tool_use" || b.type === "server_tool_use") && typeof b.id === "string") ids.push(b.id);
      else if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    }
  }
  return assistantFingerprint(ids, texts);
}

function openaiResponsesIdentity(body: Record<string, unknown>, items: Array<Record<string, unknown>>): ConversationIdentity {
  const idx = items.findIndex(
    (it) =>
      it &&
      (it.role === "assistant" ||
        it.type === "function_call" ||
        it.type === "local_shell_call" ||
        it.type === "shell_call" ||
        it.type === "custom_tool_call" ||
        it.type === "reasoning"),
  );
  if (idx === -1) return { fresh: !body.previous_response_id, fingerprint: null };
  const ids: string[] = [];
  const texts: string[] = [];
  for (let i = idx; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    if (
      it.role === "user" ||
      it.type === "function_call_output" ||
      it.type === "local_shell_call_output" ||
      it.type === "shell_call_output" ||
      it.type === "custom_tool_call_output"
    ) break;
    if (typeof it.call_id === "string") ids.push(it.call_id);
    if (it.role === "assistant") {
      if (typeof it.content === "string") texts.push(it.content);
      else if (Array.isArray(it.content)) {
        for (const p of it.content as Array<Record<string, unknown>>) {
          if (p && typeof p.text === "string") texts.push(p.text);
        }
      }
    }
  }
  return { fresh: false, fingerprint: assistantFingerprint(ids, texts) };
}

function openaiChatIdentity(msgs: Array<Record<string, unknown>>): ConversationIdentity {
  const first = msgs.find((m) => m && m.role === "assistant");
  if (!first) return { fresh: true, fingerprint: null };
  const ids: string[] = [];
  if (Array.isArray(first.tool_calls)) {
    for (const tc of first.tool_calls as Array<Record<string, unknown>>) {
      if (tc && typeof tc.id === "string") ids.push(tc.id);
    }
  }
  const texts = typeof first.content === "string" ? [first.content] : [];
  return { fresh: false, fingerprint: assistantFingerprint(ids, texts) };
}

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

function autoCtxLatestKey(firstHash: string): string {
  return `auto_ctx:v2:${firstHash}:latest`;
}

function autoCtxConvKey(firstHash: string, fingerprint: string): string {
  return `auto_ctx:v2:${firstHash}:conv:${sha256(fingerprint).slice(0, 32)}`;
}

function putAutoCtx(engine: CodeMeshEngine, sessionId: string, key: string, text: string | null): void {
  engine.store.putProxyRewrite({
    sessionId,
    rewriteKey: key,
    rewrittenText: text,
    obsId: null,
    rawBytes: 0,
    rewrittenBytes: text ? utf8Bytes(text) : 0,
  });
}

/** Bind the auto-context block injected on a conversation's first turn to that conversation's fingerprint. */
export function bindAutoContextToConversation(
  engine: CodeMeshEngine,
  binding: PendingAutoContextBinding,
  fingerprint: string,
): void {
  const key = autoCtxConvKey(binding.firstHash, fingerprint);
  if (engine.store.getProxyRewrite(binding.sessionId, key)) return;
  putAutoCtx(engine, binding.sessionId, key, binding.text);
}

/** Build a fresh auto-context block from the current index head (no session ledger: a fresh conversation has read nothing). */
function buildAutoContextBlock(engine: CodeMeshEngine, firstUserText: string, budget: number): string | null {
  const headTx = engine.store.getHeadTx();
  if (headTx === 0 || engine.store.getFiles(headTx).length === 0) return null;
  const sel = selectContext(engine.store, engine.syncEngine, engine.projectRoot, {
    task: firstUserText,
    budget,
    includeDiff: false,
  });
  if (sel.symbols.length === 0 && sel.testAnchors.length === 0) return null;
  return `<codemesh_auto_context>\n${formatSelectedContext(sel, budget)}\n</codemesh_auto_context>`;
}

function getOrBuildAutoContext(
  engine: CodeMeshEngine,
  sessionId: string,
  firstUserText: string,
  budget: number,
  stats: ProxyStats,
  conversation: ConversationIdentity,
  meta?: TransformMeta,
): string | null {
  if (!firstUserText.trim()) return null;
  if (firstUserText.includes("<codemesh_auto_context>")) return null;
  const firstHash = sha256(firstUserText);
  const latestKey = autoCtxLatestKey(firstHash);

  if (conversation.fresh) {
    // New conversation: never replay a block built for an earlier conversation against an older index state
    const block = buildAutoContextBlock(engine, firstUserText, budget);
    putAutoCtx(engine, sessionId, latestKey, block);
    stats.freshConversations += 1;
    if (meta) meta.pendingBinding = { sessionId, firstHash, text: block };
    if (block) stats.autoSelectionsInjected += 1;
    return block;
  }

  // Historical replay: reuse exactly what this conversation saw on its first turn
  const convKey = conversation.fingerprint ? autoCtxConvKey(firstHash, conversation.fingerprint) : null;
  if (convKey) {
    const bound = engine.store.getProxyRewrite(sessionId, convKey);
    if (bound) {
      if (bound.rewrittenText) stats.autoSelectionsInjected += 1;
      return bound.rewrittenText;
    }
  }
  // Unbound (response binding unavailable, or proxy started mid-conversation): fall back to the most
  // recent fresh build for this opening prompt, else build from the current head; then pin it.
  const latest = engine.store.getProxyRewrite(sessionId, latestKey);
  const block = latest ? latest.rewrittenText : buildAutoContextBlock(engine, firstUserText, budget);
  if (convKey) putAutoCtx(engine, sessionId, convKey, block);
  else if (!latest) putAutoCtx(engine, sessionId, latestKey, block);
  if (block) stats.autoSelectionsInjected += 1;
  return block;
}

export function transformProxyRequest(
  engine: CodeMeshEngine,
  provider: ProxyProvider,
  sessionId: string,
  body: Record<string, unknown>,
  options: { autoSelect?: boolean; autoSelectBudget?: number; minCompressBytes?: number },
  stats: ProxyStats,
  meta: TransformMeta = {},
): Record<string, unknown> {
  const minCompressBytes = options.minCompressBytes ?? DEFAULT_MIN_COMPRESS_BYTES;
  const autoSelect = options.autoSelect !== false;
  const autoSelectBudget = options.autoSelectBudget ?? DEFAULT_AUTO_SELECT_BUDGET;
  const liveContentHashes = new Set<string>();
  // Rewrite memo keys are versioned so v2.6.0 decisions (made without tool-origin awareness) are never replayed
  const K = "v2:";

  if (provider === "anthropic" && Array.isArray(body.messages)) {
    const messages = body.messages as Array<Record<string, unknown>>;
    let firstUserInjected = false;

    // Map every tool_use id to its originating tool name + arguments
    const origins = new Map<string, ToolOrigin>();
    for (const msg of messages) {
      if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const b of msg.content as Array<Record<string, unknown>>) {
        if (b && (b.type === "tool_use" || b.type === "server_tool_use") && typeof b.id === "string") {
          origins.set(b.id, classifyToolOrigin(typeof b.name === "string" ? b.name : "", b.input));
        }
      }
    }
    const firstAssistant = messages.find((m) => m && m.role === "assistant");
    const conversation: ConversationIdentity = firstAssistant
      ? { fresh: false, fingerprint: anthropicAssistantFingerprint(firstAssistant.content) }
      : { fresh: true, fingerprint: null };
    meta.conversation = conversation;

    for (const msg of messages) {
      if (msg.role !== "user") continue;
      if (typeof msg.content === "string") {
        if (autoSelect && !firstUserInjected) {
          firstUserInjected = true;
          const ctxBlock = getOrBuildAutoContext(
            engine, sessionId, msg.content, autoSelectBudget, stats, conversation, meta,
          );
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
          const ctxBlock = getOrBuildAutoContext(
            engine, sessionId, textBlock.text, autoSelectBudget, stats, conversation, meta,
          );
          if (ctxBlock) textBlock.text = `${textBlock.text}\n\n${ctxBlock}`;
        }
      }

      for (const block of blocks) {
        if (!block || block.type !== "tool_result") continue;
        const text = extractTextFromAnthropicContent(block.content);
        if (text === null) continue;
        const toolUseId = typeof block.tool_use_id === "string" && block.tool_use_id ? block.tool_use_id : null;
        const origin = (toolUseId && origins.get(toolUseId)) || UNKNOWN_ORIGIN;
        const hash = sha256(text);
        const key = toolUseId ? `${K}tr:${origin.kind}:${toolUseId}:${hash.slice(0, 16)}` : `${K}tr:${hash}`;
        const rewritten = rewriteSingleToolText(
          engine,
          sessionId,
          key,
          text,
          minCompressBytes,
          liveContentHashes,
          stats,
          origin,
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

    const origins = new Map<string, ToolOrigin>();
    for (const it of items) {
      if (!it || typeof it.call_id !== "string") continue;
      if (it.type === "function_call") {
        origins.set(it.call_id, classifyToolOrigin(typeof it.name === "string" ? it.name : "", it.arguments));
      } else if (it.type === "local_shell_call") {
        origins.set(it.call_id, classifyToolOrigin("local_shell", it.action));
      } else if (it.type === "shell_call") {
        origins.set(it.call_id, classifyToolOrigin("shell", it.action));
      } else if (it.type === "custom_tool_call") {
        origins.set(it.call_id, classifyToolOrigin(typeof it.name === "string" ? it.name : "", it.input));
      }
    }
    const conversation = openaiResponsesIdentity(body, items);
    meta.conversation = conversation;
    // With server-side state (`previous_response_id`) the first user item is not the conversation start
    const allowInject = autoSelect && !body.previous_response_id;

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if (allowInject && !firstUserInjected && item.role === "user") {
        if (typeof item.content === "string") {
          firstUserInjected = true;
          const ctxBlock = getOrBuildAutoContext(
            engine, sessionId, item.content, autoSelectBudget, stats, conversation, meta,
          );
          if (ctxBlock) item.content = `${item.content}\n\n${ctxBlock}`;
        } else if (Array.isArray(item.content)) {
          const tPart = (item.content as Array<Record<string, unknown>>).find(
            (p) => p && (p.type === "input_text" || p.type === "text") && typeof p.text === "string",
          );
          if (tPart && typeof tPart.text === "string") {
            firstUserInjected = true;
            const ctxBlock = getOrBuildAutoContext(
              engine, sessionId, tPart.text, autoSelectBudget, stats, conversation, meta,
            );
            if (ctxBlock) tPart.text = `${tPart.text}\n\n${ctxBlock}`;
          }
        }
      }

      if (
        (item.type === "function_call_output" ||
          item.type === "local_shell_call_output" ||
          item.type === "shell_call_output" ||
          item.type === "custom_tool_call_output") &&
        typeof item.output === "string"
      ) {
        const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : null;
        const origin = (callId && origins.get(callId)) || UNKNOWN_ORIGIN;
        const hash = sha256(item.output);
        const key = callId ? `${K}fco:${origin.kind}:${callId}:${hash.slice(0, 16)}` : `${K}fco:${hash}`;
        const rewritten = rewriteSingleToolText(
          engine,
          sessionId,
          key,
          item.output,
          minCompressBytes,
          liveContentHashes,
          stats,
          origin,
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

    const origins = new Map<string, ToolOrigin>();
    for (const m of msgs) {
      if (!m || m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
      for (const tc of m.tool_calls as Array<Record<string, unknown>>) {
        if (!tc || typeof tc.id !== "string") continue;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        origins.set(tc.id, classifyToolOrigin(typeof fn.name === "string" ? fn.name : "", fn.arguments));
      }
    }
    const conversation = openaiChatIdentity(msgs);
    meta.conversation = conversation;

    for (const msg of msgs) {
      if (!msg || typeof msg !== "object") continue;
      if (autoSelect && !firstUserInjected && msg.role === "user" && typeof msg.content === "string") {
        firstUserInjected = true;
        const ctxBlock = getOrBuildAutoContext(
          engine, sessionId, msg.content, autoSelectBudget, stats, conversation, meta,
        );
        if (ctxBlock) msg.content = `${msg.content}\n\n${ctxBlock}`;
      }
      if (msg.role === "tool" && typeof msg.content === "string") {
        const callId = typeof msg.tool_call_id === "string" && msg.tool_call_id ? msg.tool_call_id : null;
        const origin = (callId && origins.get(callId)) || UNKNOWN_ORIGIN;
        const hash = sha256(msg.content);
        const key = callId ? `${K}tc:${origin.kind}:${callId}:${hash.slice(0, 16)}` : `${K}tc:${hash}`;
        const rewritten = rewriteSingleToolText(
          engine,
          sessionId,
          key,
          msg.content,
          minCompressBytes,
          liveContentHashes,
          stats,
          origin,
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

/** Accumulates the first assistant turn from a response so a fresh conversation can be bound to its auto-context. */
interface AssistantAccumulator {
  ids: string[];
  texts: Map<number, string>;
  /** Set when a complete (non-delta) assistant payload was seen; overrides deltas. */
  final: { ids: string[]; texts: string[] } | null;
}

function newAssistantAccumulator(): AssistantAccumulator {
  return { ids: [], texts: new Map(), final: null };
}

function sniffAssistantFromJson(obj: Record<string, unknown>, acc: AssistantAccumulator): void {
  // Anthropic streaming events
  if (obj.type === "content_block_start" && obj.content_block && typeof obj.content_block === "object") {
    const cb = obj.content_block as Record<string, unknown>;
    const idx = typeof obj.index === "number" ? obj.index : acc.texts.size;
    if ((cb.type === "tool_use" || cb.type === "server_tool_use") && typeof cb.id === "string") acc.ids.push(cb.id);
    else if (cb.type === "text") acc.texts.set(idx, typeof cb.text === "string" ? cb.text : "");
    return;
  }
  if (obj.type === "content_block_delta" && obj.delta && typeof obj.delta === "object") {
    const d = obj.delta as Record<string, unknown>;
    const idx = typeof obj.index === "number" ? obj.index : 0;
    if (d.type === "text_delta" && typeof d.text === "string" && acc.texts.has(idx)) {
      acc.texts.set(idx, (acc.texts.get(idx) ?? "") + d.text);
    }
    return;
  }
  // Anthropic non-streaming message
  if (obj.type === "message" && Array.isArray(obj.content)) {
    const ids: string[] = [];
    const texts: string[] = [];
    for (const b of obj.content as Array<Record<string, unknown>>) {
      if (!b) continue;
      if ((b.type === "tool_use" || b.type === "server_tool_use") && typeof b.id === "string") ids.push(b.id);
      else if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    }
    acc.final = { ids, texts };
    return;
  }
  // OpenAI Responses (JSON body or `response.completed` event)
  const output = Array.isArray(obj.output)
    ? obj.output
    : obj.response && typeof obj.response === "object" && Array.isArray((obj.response as Record<string, unknown>).output)
      ? ((obj.response as Record<string, unknown>).output as unknown[])
      : null;
  if (output) {
    const ids: string[] = [];
    const texts: string[] = [];
    for (const it of output as Array<Record<string, unknown>>) {
      if (!it) continue;
      if (typeof it.call_id === "string") ids.push(it.call_id);
      if (it.role === "assistant" && Array.isArray(it.content)) {
        for (const p of it.content as Array<Record<string, unknown>>) {
          if (p && typeof p.text === "string") texts.push(p.text);
        }
      }
    }
    acc.final = { ids, texts };
    return;
  }
  // OpenAI Chat Completions (JSON body or streaming delta)
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const ch = obj.choices[0] as Record<string, unknown>;
    const m = (ch.message ?? ch.delta) as Record<string, unknown> | undefined;
    if (!m) return;
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Array<Record<string, unknown>>) {
        if (tc && typeof tc.id === "string" && !acc.ids.includes(tc.id)) acc.ids.push(tc.id);
      }
    }
    if (typeof m.content === "string") acc.texts.set(0, (ch.message ? "" : acc.texts.get(0) ?? "") + m.content);
  }
}

function assistantAccumulatorFingerprint(acc: AssistantAccumulator): string | null {
  const ids = acc.final ? acc.final.ids : acc.ids;
  const texts = acc.final
    ? acc.final.texts
    : [...acc.texts.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t);
  if (ids.length === 0 && texts.every((t) => t.length === 0)) return null;
  return assistantFingerprint(ids, texts);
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
  // Per-conversation epoch telemetry (advisory compaction decisions are evaluated per session)
  const epochs = new Map<string, { turns: number; firstInputTokens: number | null }>();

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
    sourceResultsPreserved: 0,
    freshConversations: 0,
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
    let reqSid: string | null = null;
    const meta: TransformMeta = {};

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
        reqSid = sid;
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
          meta,
        );
        forwardBody = Buffer.from(JSON.stringify(transformed), "utf-8");
        const ep = epochs.get(sid);
        if (!ep || meta.conversation?.fresh) epochs.set(sid, { turns: 1, firstInputTokens: null });
        else ep.turns += 1;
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
    const assistantAcc = newAssistantAccumulator();
    const wantBinding = meta.pendingBinding !== undefined && up.status >= 200 && up.status < 300;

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
              const evt = JSON.parse(jsonStr) as Record<string, unknown>;
              sniffUsageFromJson(evt, reqUsage);
              if (wantBinding) sniffAssistantFromJson(evt, assistantAcc);
            } catch {
              // Ignore non-JSON SSE lines
            }
          }
        } else if (contentType.includes("application/json")) {
          fullChunks.push(buf);
        }
      }
      if (isSse) {
        sseBuffer += decoder.decode();
        for (const line of sseBuffer.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === "[DONE]") continue;
          try {
            const evt = JSON.parse(jsonStr) as Record<string, unknown>;
            sniffUsageFromJson(evt, reqUsage);
            if (wantBinding) sniffAssistantFromJson(evt, assistantAcc);
          } catch {
            // Ignore non-JSON trailing SSE lines
          }
        }
      } else if (fullChunks.length > 0) {
        try {
          const parsed = JSON.parse(Buffer.concat(fullChunks).toString("utf-8")) as Record<string, unknown>;
          sniffUsageFromJson(parsed, reqUsage);
          if (wantBinding) sniffAssistantFromJson(parsed, assistantAcc);
        } catch {
          // Ignore malformed JSON responses
        }
      }

      // Bind this fresh conversation's first-turn auto-context to its first assistant turn, so its later
      // turns replay exactly this block even if another conversation with the same opening prompt starts meanwhile
      if (wantBinding && meta.pendingBinding) {
        const fp = assistantAccumulatorFingerprint(assistantAcc);
        if (fp) {
          try {
            bindAutoContextToConversation(engine, meta.pendingBinding, fp);
          } catch {
            // Fail open: later turns fall back to the latest fresh build for this opening prompt
          }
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
        const ep = reqSid ? epochs.get(reqSid) : undefined;
        if (ep && ep.firstInputTokens === null && totalIn > 0) {
          ep.firstInputTokens = totalIn;
        }
        stats.lastCompactionDecision = evaluateCompaction(
          {
            currentTokens: totalIn,
            estimatedCompactedTokens: Math.max(4000, ep?.firstInputTokens ?? 10000),
            epochTurns: ep?.turns ?? 1,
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
