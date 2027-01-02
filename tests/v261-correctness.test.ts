import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine, evaluateCompaction } from "../src/engine/index.js";
import {
  classifyToolOrigin,
  createCodemeshProxyServer,
  isInspectionCommand,
  looksLikeCommandOrTestLog,
} from "../src/harness/api-proxy.js";

/** Source file that *looks* like a test log to content heuristics (PASS/FAIL/ERROR keys at line starts). */
function makeStatusSource(): string {
  const lines = [
    "// Status codes used by the verdict reporter.",
    "export const Verdict = {",
    '  PASS: "pass",',
    '  FAIL: "fail",',
    '  ERROR: "error",',
    '  SKIP: "skip",',
    "} as const;",
    "",
  ];
  for (let i = 0; i < 30; i++) {
    lines.push(`export function verdictHelper${i}(input: number): string {`);
    lines.push(`  return input > ${i} ? Verdict.PASS : Verdict.FAIL; // helper ${i} padding padding`);
    lines.push("}");
    if (i === 17) lines.push('export const RELEASE_CODENAME = "saffron-80719";');
  }
  return lines.join("\n");
}

function makePytestLog(): string {
  const lines = ["=== test session starts ===", "collected 40 items"];
  for (let i = 1; i <= 8; i++) {
    lines.push(`___ test_case_${i} ___`);
    lines.push(("    state = {'payload': '" + "q".repeat(100) + "'}\n").repeat(6));
    lines.push(`E   AssertionError: mismatch in case ${i}`);
  }
  lines.push("=== short test summary info ===");
  for (let i = 1; i <= 8; i++) lines.push(`FAILED tests/test_verdict.py::test_case_${i} - AssertionError`);
  lines.push("=== 8 failed, 32 passed in 1.11s ===");
  return lines.join("\n");
}

interface Upstream {
  url: string;
  bodies: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

/** Fake Anthropic upstream: request n replies with a tool_use id `toolu_<n>` (odd n → JSON, even n → SSE). */
async function startUpstream(): Promise<Upstream> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
      const n = bodies.length;
      const id = `toolu_${n}`;
      if (n % 2 === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "message",
            role: "assistant",
            content: [{ type: "tool_use", id, name: "Read", input: { file_path: "src/fruit.ts" } }],
            usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 900, output_tokens: 10 },
          }),
        );
      } else {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":900,"output_tokens":0}}}\n\n',
        );
        res.write(
          `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"${id}","name":"Read","input":{}}}\n\n`,
        );
        res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":10}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function post(url: string, body: unknown): Promise<void> {
  const r = await fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await r.text();
}

describe("v2.6.1 correctness fixes", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-v261-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "status.ts"), makeStatusSource());
    writeFileSync(
      join(root, "src", "fruit.ts"),
      ["export function pickFruit(): string {", '  return "apricot";', "}", ""].join("\n"),
    );
    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();
  });

  afterEach(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("classifies tool origins from tool name and arguments", () => {
    expect(classifyToolOrigin("Read", { file_path: "src/a.ts" }).kind).toBe("source");
    expect(classifyToolOrigin("mcp__codemesh__source", { target: "a.ts" }).kind).toBe("source");
    expect(classifyToolOrigin("Grep", { pattern: "PASS" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: "pytest -q" }).kind).toBe("command");
    expect(classifyToolOrigin("Bash", { command: "cd repo && npm test 2>&1 | tail -50" }).kind).toBe("command");
    expect(classifyToolOrigin("Bash", { command: "cd repo && cat src/a.ts | head -80" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: "sed -n '1,200p' src/a.ts" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: "git diff HEAD~1 -- src" }).kind).toBe("source");
    expect(classifyToolOrigin("shell", JSON.stringify({ command: ["bash", "-lc", "go test ./..."] })).kind).toBe("command");
    expect(classifyToolOrigin("shell", JSON.stringify({ command: ["bash", "-lc", "nl -ba src/a.ts"] })).kind).toBe("source");
    expect(isInspectionCommand("FOO=1 rg -n PASS src")).toBe(true);
    expect(isInspectionCommand("git status")).toBe(true);
    expect(isInspectionCommand("git commit -m x")).toBe(false);
    expect(classifyToolOrigin("Bash", { command: "git -C /repo diff HEAD~1" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: "git -c color.ui=false show HEAD:a.ts" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: "sed -n '1,50p;q' src/status.ts" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: 'echo "=== running ===" && pytest -q' }).kind).toBe("command");
    expect(classifyToolOrigin("Bash", { command: "rm -rf tmp && go test ./..." }).kind).toBe("command");
    expect(classifyToolOrigin("Bash", { command: "cat src/status.ts && pytest -q" }).kind).toBe("source");
    expect(classifyToolOrigin("Bash", { command: 'echo "PASS"' }).kind).toBe("source");
    expect(classifyToolOrigin("shell_command", { command: "pytest -q" }).kind).toBe("command");
    expect(classifyToolOrigin("shell_command", { command: "cat src/status.ts" }).kind).toBe("source");
    expect(classifyToolOrigin("shell", { commands: ["echo running", "pytest -q"] }).kind).toBe("command");
    expect(classifyToolOrigin("shell", { commands: ["cat src/status.ts", "pytest -q"] }).kind).toBe("source");
    expect(isInspectionCommand("env -u FOO BAR=1 git --git-dir=/tmp/g diff")).toBe(true);
    expect(isInspectionCommand("env FOO=1 command pytest -q")).toBe(false);

    // Tightened content heuristic: a long file that merely mentions PASS is not a log
    const mention = Array.from({ length: 80 }, (_, i) => `const v${i} = Verdict.PASS; // ${i}`).join("\n");
    expect(looksLikeCommandOrTestLog(mention)).toBe(false);
  });

  it("never compresses source reads as test output, even when the content looks like a log", async () => {
    const up = await startUpstream();
    const proxy = await createCodemeshProxyServer(engine, {
      upstreamBaseUrl: up.url,
      provider: "anthropic",
      sessionId: "p-src",
      autoSelect: false,
    }).start();
    const source = makeStatusSource();
    const log = makePytestLog();
    expect(Buffer.byteLength(source)).toBeGreaterThan(1500);
    expect(looksLikeCommandOrTestLog(source)).toBe(true); // content alone is ambiguous → origin must decide

    try {
      await post(proxy.url, {
        model: "claude-sonnet",
        messages: [
          { role: "user", content: "What is RELEASE_CODENAME in src/status.ts?" },
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "tu_read", name: "Read", input: { file_path: "src/status.ts" } },
              { type: "tool_use", id: "tu_cat", name: "Bash", input: { command: "cat src/status.ts" } },
              { type: "tool_use", id: "tu_test", name: "Bash", input: { command: "pytest -q tests" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu_read", content: [{ type: "text", text: source }] },
              // Byte-identical duplicate of a live verbatim read → dedup notice is fine (copy still in request)
              { type: "tool_result", tool_use_id: "tu_cat", content: source },
              { type: "tool_result", tool_use_id: "tu_test", content: log },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_sed", name: "Bash", input: { command: "sed -n '1,200p' src/status.ts" } }],
          },
          // Not byte-identical (trailing newline) → must be delivered verbatim
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_sed", content: `${source}\n` }] },
          // tool_result with no matching tool_use in this request → unknown origin → verbatim
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_orphan", content: `${source}\n\n` }] },
        ],
      });

      const msgs = up.bodies[0].messages as Array<{ content: Array<{ content: unknown }> }>;
      const results = msgs[2].content;
      const readText = (results[0].content as Array<{ text: string }>)[0].text;
      expect(readText).toBe(source);
      expect(readText).toContain("saffron-80719");
      expect(results[1].content).toContain("duplicate read");
      expect(String(results[2].content)).toContain("obs-");
      expect(String(results[2].content).length).toBeLessThan(log.length * 0.5);
      expect(msgs[4].content[0].content).toBe(`${source}\n`);
      expect(msgs[5].content[0].content).toBe(`${source}\n\n`);

      const stats = proxy.getStats();
      expect(stats.toolResultsCompressed).toBe(1);
      expect(stats.sourceResultsPreserved).toBe(3);
    } finally {
      await proxy.close();
      await up.close();
    }
  });

  it("rebuilds auto-context for fresh conversations after the index advances, while replaying history byte-identically", async () => {
    const up = await startUpstream();
    // No explicit session id: the derived id is identical for conversations with the same opening prompt
    const proxy = await createCodemeshProxyServer(engine, {
      upstreamBaseUrl: up.url,
      provider: "anthropic",
      autoSelect: true,
      autoSelectBudget: 2500,
    }).start();
    const prompt = "What string does `pickFruit` in `src/fruit.ts` return?";
    const firstUser = (i: number): string => (up.bodies[i].messages as Array<{ content: string }>)[0].content;

    try {
      // Conversation A, turn 1 (JSON response → binds toolu_1)
      await post(proxy.url, { model: "claude-sonnet", messages: [{ role: "user", content: prompt }] });
      expect(firstUser(0)).toContain("<codemesh_auto_context>");
      expect(firstUser(0)).toContain("apricot");
      const txBefore = engine.store.getHeadTx();

      // Source changes and the index advances
      writeFileSync(
        join(root, "src", "fruit.ts"),
        ["export function pickFruit(): string {", '  return "tangerine";', "}", ""].join("\n"),
      );
      engine.sync();
      expect(engine.store.getHeadTx()).toBeGreaterThan(txBefore);

      // Conversation B, turn 1: same opening prompt, fresh → must see current source (SSE response → binds toolu_2)
      await post(proxy.url, { model: "claude-sonnet", messages: [{ role: "user", content: prompt }] });
      expect(firstUser(1)).toContain("tangerine");
      expect(firstUser(1)).not.toContain("apricot");
      expect(firstUser(1)).not.toContain("[in context:");

      // Conversation A, turn 2: historical replay keeps A's original block byte-identical (cache-safe)
      await post(proxy.url, {
        model: "claude-sonnet",
        messages: [
          { role: "user", content: prompt },
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/fruit.ts" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
        ],
      });
      expect(firstUser(2)).toBe(firstUser(0));

      // Conversation B, turn 2: replays B's block, not A's and not the latest by accident
      await post(proxy.url, {
        model: "claude-sonnet",
        messages: [
          { role: "user", content: prompt },
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "src/fruit.ts" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "ok" }] },
        ],
      });
      expect(firstUser(3)).toBe(firstUser(1));

      // Conversation C, fresh again with no change: full source delivered (no cross-conversation read-ledger notices)
      await post(proxy.url, { model: "claude-sonnet", messages: [{ role: "user", content: prompt }] });
      expect(firstUser(4)).toContain("tangerine");
      expect(firstUser(4)).not.toContain("[in context:");

      expect(proxy.getStats().freshConversations).toBe(3);
    } finally {
      await proxy.close();
      await up.close();
    }
  });

  it("never lets turn_limit bypass the floor or the cost model; only hard_limit overrides economics", () => {
    // Reported reproduction: turn 24, 15K → 10K, one remaining turn
    const repro = evaluateCompaction(
      { currentTokens: 15000, estimatedCompactedTokens: 10000, epochTurns: 24, remainingTurns: 1 },
      { pricing: "anthropic_5m" },
    );
    expect(repro.keepCostUnits).toBe(1500);
    expect(repro.compactCostUnits).toBe(12500);
    expect(repro.shouldCompact).toBe(false);

    // Above the floor but compaction still costs more over the effective horizon
    const late = evaluateCompaction(
      { currentTokens: 30000, estimatedCompactedTokens: 12000, epochTurns: 30, remainingTurns: 1 },
      { pricing: "anthropic_5m" },
    );
    expect(late.shouldCompact).toBe(false);

    // Legitimate turn_limit: above floor, cheaper than staying cached, savings below minSavingsRatio
    const legit = evaluateCompaction(
      { currentTokens: 25000, estimatedCompactedTokens: 10000, epochTurns: 24 },
      { pricing: "anthropic_5m" },
    );
    expect(legit.shouldCompact).toBe(true);
    expect(legit.reason).toBe("turn_limit");
    expect(legit.compactCostUnits).toBeLessThan(legit.keepCostUnits);

    // Capacity guard still fires regardless of economics
    const hard = evaluateCompaction(
      { currentTokens: 50000, estimatedCompactedTokens: 10000, epochTurns: 2, remainingTurns: 1 },
      { pricing: "anthropic_5m" },
    );
    expect(hard.shouldCompact).toBe(true);
    expect(hard.reason).toBe("hard_limit");

    // Exhaustive invariant sweep
    for (const pricing of ["anthropic_5m", "anthropic_1h", "openai"] as const) {
      for (let N = 2000; N < 48000; N += 1500) {
        for (const C of [1000, 4000, 8000, 10000, 16000, 24000]) {
          for (const epochTurns of [1, 5, 12, 24, 40]) {
            for (const remainingTurns of [undefined, 1, 2, 4, 8, 20]) {
              const d = evaluateCompaction({ currentTokens: N, estimatedCompactedTokens: C, epochTurns, remainingTurns }, { pricing });
              if (d.shouldCompact && d.reason !== "hard_limit") {
                expect(N).toBeGreaterThanOrEqual(24000);
                expect(d.compactCostUnits).toBeLessThan(d.keepCostUnits);
              }
            }
          }
        }
      }
    }
  });

  it("enforces origin-aware compression and conversation-scoped auto-context on OpenAI Responses and Chat APIs", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
        const n = bodies.length;
        if ((req.url ?? "").startsWith("/v1/responses")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              output: [
                {
                  type: "shell_call",
                  call_id: `oai_${n}`,
                  action: { commands: ["cat src/status.ts"] },
                },
              ],
              usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 },
            }),
          );
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [{ id: `chat_${n}`, type: "function", function: { name: "read_file", arguments: "{}" } }],
                  },
                },
              ],
              usage: { prompt_tokens: 200, completion_tokens: 10 },
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const upUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const proxy = await createCodemeshProxyServer(engine, {
      upstreamBaseUrl: upUrl,
      provider: "openai",
      autoSelect: true,
      autoSelectBudget: 2500,
    }).start();

    const source = makeStatusSource();
    const log = makePytestLog();
    const prompt = "What string does `pickFruit` in `src/fruit.ts` return?";
    const postJson = async (path: string, body: unknown) => {
      const r = await fetch(`${proxy.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await r.text();
    };

    try {
      // Responses API: fresh conversation A sees apricot
      await postJson("/v1/responses", {
        model: "gpt-test",
        input: [{ role: "user", content: prompt }],
      });
      const respFirst0 = (bodies[0].input as Array<{ content: string }>)[0].content;
      expect(respFirst0).toContain("apricot");

      // Advance index
      writeFileSync(
        join(root, "src", "fruit.ts"),
        ["export function pickFruit(): string {", '  return "tangerine";', "}", ""].join("\n"),
      );
      engine.sync();

      // Responses API: fresh conversation B with same prompt sees tangerine
      await postJson("/v1/responses", {
        model: "gpt-test",
        input: [{ role: "user", content: prompt }],
      });
      const respFirst1 = (bodies[1].input as Array<{ content: string }>)[0].content;
      expect(respFirst1).toContain("tangerine");
      expect(respFirst1).not.toContain("apricot");

      // Responses API: replay of conversation A keeps apricot byte-identically, preserves shell cat/read_file, compresses shell_call pytest
      await postJson("/v1/responses", {
        model: "gpt-test",
        input: [
          { role: "user", content: prompt },
          { type: "shell_call", call_id: "oai_1", action: { commands: ["cat src/status.ts"] } },
          { type: "shell_call_output", call_id: "oai_1", output: source },
          { type: "function_call", call_id: "rf_1", name: "read_file", arguments: JSON.stringify({ path: "src/status.ts" }) },
          { type: "function_call_output", call_id: "rf_1", output: `${source}\n` },
          { type: "shell_call", call_id: "sh_run", name: "shell", action: { commands: ["echo running", "pytest -q"] } },
          { type: "shell_call_output", call_id: "sh_run", output: log },
        ],
      });
      const inp2 = bodies[2].input as Array<{ content?: string; output?: string }>;
      expect(inp2[0].content).toBe(respFirst0);
      expect(inp2[2].output).toBe(source);
      expect(inp2[4].output).toBe(`${source}\n`);
      expect(inp2[6].output).toContain("obs-");
      expect(String(inp2[6].output).length).toBeLessThan(log.length * 0.5);

      // Chat Completions API: read_file and shell cat stay verbatim; shell pytest compresses
      await postJson("/v1/chat/completions", {
        model: "gpt-test",
        messages: [
          { role: "user", content: "Inspect status and run tests" },
          {
            role: "assistant",
            tool_calls: [
              { id: "c_read", type: "function", function: { name: "read_file", arguments: "{}" } },
              { id: "c_cat", type: "function", function: { name: "shell", arguments: JSON.stringify({ command: "cat src/status.ts" }) } },
              { id: "c_test", type: "function", function: { name: "shell", arguments: JSON.stringify({ command: "pytest -q" }) } },
            ],
          },
          { role: "tool", tool_call_id: "c_read", content: source },
          { role: "tool", tool_call_id: "c_cat", content: `${source}\n` },
          { role: "tool", tool_call_id: "c_test", content: log },
        ],
      });
      const chatMsgs = bodies[3].messages as Array<{ content: string }>;
      expect(chatMsgs[2].content).toBe(source);
      expect(chatMsgs[3].content).toBe(`${source}\n`);
      expect(chatMsgs[4].content).toContain("obs-");
      expect(chatMsgs[4].content.length).toBeLessThan(log.length * 0.5);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("isolates memo keys when synthetic tool_use_id values are reused across conversations", async () => {
    const up = await startUpstream();
    const proxy = await createCodemeshProxyServer(engine, {
      upstreamBaseUrl: up.url,
      provider: "anthropic",
      sessionId: "p-reuse",
      autoSelect: false,
    }).start();
    const source = makeStatusSource();
    const log = makePytestLog();

    try {
      // Conversation 1: synthetic id tu_1 is a Bash(pytest) call -> compressed
      await post(proxy.url, {
        model: "claude-sonnet",
        messages: [
          { role: "user", content: "Run tests" },
          { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "pytest -q" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: log }] },
        ],
      });
      const conv1Res = ((up.bodies[0].messages as Array<{ content: Array<{ content: string }> }>)[2].content[0].content);
      expect(conv1Res).toContain("obs-");

      // Conversation 2 on the same sessionId reuses tu_1 for Read(src/status.ts) -> must stay verbatim
      await post(proxy.url, {
        model: "claude-sonnet",
        messages: [
          { role: "user", content: "Read status" },
          { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "src/status.ts" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: source }] },
        ],
      });
      const conv2Res = ((up.bodies[1].messages as Array<{ content: Array<{ content: string }> }>)[2].content[0].content);
      expect(conv2Res).toBe(source);
      expect(conv2Res).toContain("saffron-80719");
    } finally {
      await proxy.close();
      await up.close();
    }
  });
});
