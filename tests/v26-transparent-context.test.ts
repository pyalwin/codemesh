import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CodeMeshEngine,
  evaluateCompaction,
  formatSelectedContext,
  linkFailureContext,
} from "../src/engine/index.js";
import { createCodemeshProxyServer } from "../src/harness/api-proxy.js";
import {
  extractShellReadTarget,
  installShims,
  isWrappableCommand,
  runWrappedCommand,
} from "../src/harness/cmd-wrap.js";
import { handleReadHook } from "../src/harness/read-hook.js";

function makePytestFailureLog(): string {
  const pad = "    state = {'payload': '" + "z".repeat(120) + "'}\n";
  const lines = ["=== test session starts ===", "collected 120 items"];
  for (let i = 1; i <= 12; i++) {
    lines.push(`___ test_case_${i} ___`);
    lines.push(pad.repeat(10));
    lines.push(`E   AssertionError: mismatch in case ${i}`);
  }
  lines.push("=== short test summary info ===");
  for (let i = 1; i <= 12; i++) {
    lines.push(`FAILED tests/context.test.ts::test_case_${i} - AssertionError: mismatch ${i}`);
  }
  lines.push("=== 12 failed, 108 passed in 2.34s ===");
  return lines.join("\n");
}

describe("v2.6.0 Transparent Cache-Aware Context Engine", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-v26-"));
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(
      join(root, "src", "context.ts"),
      [
        "export class Context {",
        "  private store = new Map<string, unknown>();",
        "  GetString(key: string): string {",
        "    const v = this.store.get(key);",
        "    return typeof v === 'string' ? v : '';",
        "  }",
        "  newResponse(body: string, contentType: string): { body: string; contentType: string } {",
        "    return { body, contentType };",
        "  }",
        "  text(data: string) {",
        "    return this.newResponse(data, 'text/plain; charset=UTF-8');",
        "  }",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "tests", "context.test.ts"),
      [
        "import { Context } from '../src/context';",
        "export function testGetString() {",
        "  const c = new Context();",
        "  return c.GetString('missing');",
        "}",
      ].join("\n"),
    );
    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();
  });

  afterEach(() => {
    engine?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("selectContext resolves sibling stems, 1-hop resolved calls, MVCC MOVED diffs, read_ledger dedup, and failure links", () => {
    const sel1 = engine.selectContext({
      task: "Implement `GetStringOrDefault` on `Context` matching `text` response helpers.",
      sessionId: "s-sel",
      budget: 3500,
    });
    expect(sel1.elapsedMs).toBeLessThan(200);
    expect(sel1.bytesUsed).toBeLessThanOrEqual(3500);
    const names = sel1.symbols.map((s) => s.name);
    expect(names).toContain("Context.GetString");
    expect(names).toContain("Context.text");
    expect(names).toContain("Context.newResponse");
    expect(sel1.testAnchors.some((t) => t.path === "tests/context.test.ts")).toBe(true);

    // Inject a 6-line header comment shifting lines -> Phase 2 selectContext shows MVCC diff & skips unchanged spans
    const orig = readFileSync(join(root, "src", "context.ts"), "utf-8");
    const header = Array.from({ length: 6 }, (_, i) => `// shift line ${i + 1}`).join("\n") + "\n";
    writeFileSync(join(root, "src", "context.ts"), header + orig);

    const sel2 = engine.selectContext({
      task: "Verify `GetStringOrDefault` with `GetString` after colleague shift.",
      sessionId: "s-sel",
      budget: 3500,
    });
    expect(sel2.sinceTx).toBe(1);
    expect(sel2.txId).toBe(2);
    expect(sel2.diffText).toBeDefined();
    expect(sel2.diffText).toContain("moved");
    const formatted2 = formatSelectedContext(sel2, 3500);
    expect(formatted2).toContain("Recent MVCC Changes");

    // Repeating selectContext at same tx deduplicates spans already delivered in read_ledger
    const sel3 = engine.selectContext({
      task: "Check `GetStringOrDefault` and `GetString` again.",
      sessionId: "s-sel",
      budget: 3500,
    });
    expect(sel3.symbols.some((s) => s.inSession)).toBe(true);
    expect(formatSelectedContext(sel3, 3500)).toContain("[in context:");

    // linkFailureContext resolves failing file + line to enclosing symbol
    const linked = linkFailureContext(
      engine.store,
      engine.syncEngine,
      root,
      [{ location: "src/context.ts:10", count: 1, category: "AssertionError", sample: "boom" }],
      1000,
    );
    expect(linked).not.toBeNull();
    expect(linked).toContain("Context.GetString");
  });

  it("evaluateCompaction computes exact break-even thresholds across provider cache pricing presets", () => {
    // Anthropic 5m (r_read=0.1, r_write=1.25), C=10000, K=8 => breakEven = ceil(10000 * (1 + 1.15/0.8)) = 24375
    const stay = evaluateCompaction(
      { currentTokens: 18000, estimatedCompactedTokens: 10000, epochTurns: 10 },
      { pricing: "anthropic_5m", horizonTurns: 8 },
    );
    expect(stay.shouldCompact).toBe(false);
    expect(stay.reason).toBe("stay_cached");
    expect(stay.breakEvenTokens).toBe(24375);

    const young = evaluateCompaction(
      { currentTokens: 32000, estimatedCompactedTokens: 10000, epochTurns: 3 },
      { pricing: "anthropic_5m", horizonTurns: 8 },
    );
    expect(young.shouldCompact).toBe(false);
    expect(young.reason).toBe("min_epoch_age");

    const breakEven = evaluateCompaction(
      { currentTokens: 32000, estimatedCompactedTokens: 10000, epochTurns: 8 },
      { pricing: "anthropic_5m", horizonTurns: 8 },
    );
    expect(breakEven.shouldCompact).toBe(true);
    expect(breakEven.reason).toBe("economic_breakeven");
    expect(breakEven.projectedSavingsRatio).toBeGreaterThan(0.15);

    // Anthropic 1h (r_write=2.0) has a higher break-even than OpenAI (r_write=1.0)
    const a1h = evaluateCompaction(
      { currentTokens: 32000, estimatedCompactedTokens: 10000, epochTurns: 8 },
      { pricing: "anthropic_1h", horizonTurns: 8 },
    );
    const oai = evaluateCompaction(
      { currentTokens: 32000, estimatedCompactedTokens: 10000, epochTurns: 8 },
      { pricing: "openai", horizonTurns: 8 },
    );
    expect(a1h.breakEvenTokens).toBeGreaterThan(breakEven.breakEvenTokens);
    expect(oai.breakEvenTokens).toBeLessThan(breakEven.breakEvenTokens);

    const hard = evaluateCompaction(
      { currentTokens: 50000, estimatedCompactedTokens: 10000, epochTurns: 1 },
      { pricing: "anthropic_5m", hardTokenLimit: 48000 },
    );
    expect(hard.shouldCompact).toBe(true);
    expect(hard.reason).toBe("hard_limit");
  });

  it("api-proxy memoizes tail compression, dedups duplicate reads, injects stable auto-context, and streams SSE usage", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
        if ((req.url ?? "").startsWith("/v1/messages")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":1200,"cache_creation_input_tokens":300,"output_tokens":0}}}\n\n',
          );
          res.write(
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n',
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              usage: { input_tokens: 800, input_tokens_details: { cached_tokens: 600 }, output_tokens: 20 },
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = await createCodemeshProxyServer(engine, {
      upstreamBaseUrl: `http://127.0.0.1:${upPort}`,
      provider: "anthropic",
      sessionId: "p-ant",
      autoSelect: true,
      autoSelectBudget: 2500,
    }).start();

    try {
      const bigLog = makePytestFailureLog();
      const bigRead = Array.from({ length: 100 }, (_, i) => `const row_${i} = "payload-${i}-padding";`).join("\n");

      // Turn 1: auto-context injected + bulky test log compressed + large read memoized
      const t1 = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet",
          messages: [
            { role: "user", content: "Fix `GetStringOrDefault` in `src/context.ts`" },
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "tu_log", name: "Bash", input: { command: "pytest -q" } },
                { type: "tool_use", id: "tu_r1", name: "Read", input: { file_path: "src/rows.ts" } },
              ],
            },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tu_log", content: bigLog },
                { type: "tool_result", tool_use_id: "tu_r1", content: bigRead },
              ],
            },
          ],
        }),
      });
      const sseText = await t1.text();
      expect(sseText).toContain("message_stop");

      const firstUserT1 = (receivedBodies[0].messages as Array<{ content: string }>)[0].content;
      expect(firstUserT1).toContain("<codemesh_auto_context>");
      expect(firstUserT1).toContain("Context.GetString");

      const trT1 = (receivedBodies[0].messages as Array<{ content: Array<{ content: string }> }>)[2].content;
      expect(trT1[0].content).toContain("obs-0001");
      expect(trT1[0].content).toContain("Failing Source");
      expect(trT1[0].content.length).toBeLessThan(bigLog.length * 0.4);
      expect(trT1[1].content).toBe(bigRead);

      // Turn 2: byte-identical auto-context + byte-identical prior tool_result + duplicate read deduped at tail
      await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet",
          messages: [
            { role: "user", content: "Fix `GetStringOrDefault` in `src/context.ts`" },
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "tu_log", name: "Bash", input: { command: "pytest -q" } },
                { type: "tool_use", id: "tu_r1", name: "Read", input: { file_path: "src/rows.ts" } },
              ],
            },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tu_log", content: bigLog },
                { type: "tool_result", tool_use_id: "tu_r1", content: bigRead },
              ],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tu_r2", name: "Read", input: { file_path: "src/rows.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tu_r2", content: bigRead }],
            },
          ],
        }),
      });

      const firstUserT2 = (receivedBodies[1].messages as Array<{ content: string }>)[0].content;
      expect(firstUserT2).toBe(firstUserT1);
      const msgsT2 = receivedBodies[1].messages as Array<{ content: Array<{ content: string }> }>;
      const trT2 = msgsT2[2].content;
      expect(trT2[0].content).toBe(trT1[0].content);
      expect(trT2[1].content).toBe(bigRead);
      expect(msgsT2[4].content[0].content).toContain("duplicate read");

      const stats = (await (await fetch(`${proxy.url}/_codemesh/stats`)).json()) as {
        requests: number;
        toolResultsCompressed: number;
        duplicateReadsDeduped: number;
        bytesSaved: number;
        lastUsage: { cacheReadTokens: number; outputTokens: number };
        lastCompactionDecision: { reason: string };
      };
      expect(stats.requests).toBe(2);
      expect(stats.toolResultsCompressed).toBe(2);
      expect(stats.duplicateReadsDeduped).toBe(1);
      expect(stats.bytesSaved).toBeGreaterThan(bigLog.length);
      expect(stats.lastUsage.cacheReadTokens).toBe(1200);
      expect(stats.lastUsage.outputTokens).toBe(42);
      expect(stats.lastCompactionDecision.reason).toBeDefined();

      // OpenAI Responses API path
      const oaiProxy = await createCodemeshProxyServer(engine, {
        upstreamBaseUrl: `http://127.0.0.1:${upPort}`,
        provider: "openai",
        sessionId: "p-oai",
        autoSelect: false,
      }).start();
      try {
        await fetch(`${oaiProxy.url}/v1/responses`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "gpt-test",
            input: [
              {
                type: "function_call",
                call_id: "c1",
                name: "shell",
                arguments: JSON.stringify({ command: ["bash", "-lc", "pytest -q"] }),
              },
              { type: "function_call_output", call_id: "c1", output: bigLog },
            ],
          }),
        });
        const oaiInput = receivedBodies[2].input as Array<{ output: string }>;
        expect(oaiInput[1].output).toContain("obs-0001");
      } finally {
        await oaiProxy.close();
      }
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("wraps commands with exit-code preservation, extends Bash hooks, and installs executable shims", () => {
    // 1. Command classification
    expect(isWrappableCommand("pytest -q tests/")).toBe(true);
    expect(isWrappableCommand("go test -v -count=1 .")).toBe(true);
    expect(isWrappableCommand("pytest -q | grep FAIL")).toBe(false);
    expect(isWrappableCommand("echo hi && pytest")).toBe(false);
    expect(isWrappableCommand("node dist/cli.js wrap --session s -- pytest")).toBe(false);

    // 2. Shell read extraction
    expect(extractShellReadTarget("cat src/context.ts")).toEqual({ path: "src/context.ts" });
    expect(extractShellReadTarget("sed -n '2,8p' src/context.ts")).toEqual({
      path: "src/context.ts",
      lineStart: 2,
      lineEnd: 8,
    });
    expect(extractShellReadTarget("head -n 10 src/context.ts")).toEqual({
      path: "src/context.ts",
      lineStart: 1,
      lineEnd: 10,
    });
    expect(extractShellReadTarget("cat src/context.ts | wc -l")).toBeNull();

    // 3. runWrappedCommand: small passing output passes through; failing bulky output compresses + links source
    const smallOk = runWrappedCommand(engine, {
      command: [process.execPath, "-e", "console.log('ok')"],
      sessionId: "wrap-s",
    });
    expect(smallOk.exitCode).toBe(0);
    expect(smallOk.compressed).toBe(false);
    expect(smallOk.output.trim()).toBe("ok");

    const logFile = join(root, "fail.log");
    writeFileSync(logFile, makePytestFailureLog());
    const wrappedFail = runWrappedCommand(engine, {
      command: [
        process.execPath,
        "-e",
        `const fs=require('fs'); console.log(fs.readFileSync(${JSON.stringify(logFile)},'utf8')); process.exit(3);`,
      ],
      sessionId: "wrap-s",
    });
    expect(wrappedFail.exitCode).toBe(3);
    expect(wrappedFail.compressed).toBe(true);
    expect(wrappedFail.obsId).toBe("obs-0001");
    expect(wrappedFail.output).toContain("obs-0001");

    // 4. Hook v2: PreToolUse(Bash) wraps simple pytest, ignores piped command; PostToolUse(Bash) records cat in read_ledger
    const preWrap = handleReadHook(
      engine,
      {
        hook_event_name: "PreToolUse",
        session_id: "h-bash",
        tool_name: "Bash",
        tool_input: { command: "pytest -q" },
      },
      { cliBinPath: "/opt/codemesh/dist/cli.js" },
    ) as { hookSpecificOutput?: { updatedInput?: { command?: string } } };
    expect(preWrap.hookSpecificOutput?.updatedInput?.command).toContain("wrap --session h-bash -- pytest -q");

    const prePipe = handleReadHook(
      engine,
      {
        hook_event_name: "PreToolUse",
        session_id: "h-bash",
        tool_name: "Bash",
        tool_input: { command: "pytest -q | head" },
      },
      { cliBinPath: "/opt/codemesh/dist/cli.js" },
    );
    expect(prePipe).toEqual({});

    handleReadHook(engine, {
      hook_event_name: "PostToolUse",
      session_id: "h-bash",
      tool_name: "Bash",
      tool_input: { command: "sed -n '1,10p' src/context.ts" },
    });
    const ledger = engine.getReadLedger("h-bash");
    expect(ledger).toHaveLength(1);
    expect(ledger[0].path).toBe("src/context.ts");
    expect(ledger[0].lineStart).toBe(1);
    expect(ledger[0].lineEnd).toBe(10);

    // 5. Shims installed cleanly and executable
    const shimDir = join(root, "shims");
    const installed = installShims(shimDir, join(process.cwd(), "dist", "cli.js"));
    expect(installed.length).toBeGreaterThanOrEqual(6);
    for (const p of installed) {
      expect(existsSync(p)).toBe(true);
      expect((statSync(p).mode & 0o111) !== 0).toBe(true);
    }

    // 6. CLI version reports 2.6.1
    const ver = execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "--version"], {
      encoding: "utf-8",
    }).trim();
    expect(ver).toBe("codemesh 2.6.1");
  });

  it("selectContext resolves multi-file Context collisions via counterpart affinity and consensus, and never records undelivered lines", () => {
    const collisionRoot = mkdtempSync(join(tmpdir(), "codemesh-v26-sel-"));
    mkdirSync(join(collisionRoot, "src", "jsx"), { recursive: true });
    writeFileSync(
      join(collisionRoot, "src", "context.ts"),
      [
        "export class Context {",
        "  status(code: number) { return code; }",
        "  #newResponse(body: string, ct: string) { return { body, ct }; }",
        "  text(data: string) {",
        "    return this.#newResponse(data, 'text/plain; charset=UTF-8');",
        "  }",
        "  json(obj: unknown) {",
        "    return this.#newResponse(JSON.stringify(obj), 'application/json');",
        "  }",
        "  bigMethod(input: string): string {",
        ...Array.from({ length: 40 }, (_, i) => `    const line${i} = input + "-payload-${i}-padding";`),
        "    return input;",
        "  }",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(collisionRoot, "src", "jsx", "context.ts"),
      "export interface Context<T> {\n  values: T[];\n}\n",
    );
    writeFileSync(
      join(collisionRoot, "src", "context.test.ts"),
      "import { Context } from './context';\nexport function testStatus() { return new Context().status(200); }\n",
    );

    const eng = new CodeMeshEngine({ projectRoot: collisionRoot });
    try {
      eng.sync();
      const sel = eng.selectContext({
        task: "Add `jsonl` on `Context` matching `text`/`json` with `status` and add tests in `src/context.test.ts`.",
        sessionId: "s-col",
        budget: 3500,
      });
      const names = sel.symbols.map((s) => `${s.path}:${s.name}`);
      expect(names).toContain("src/context.ts:Context.text");
      expect(names).toContain("src/context.ts:Context.json");
      expect(names).toContain("src/context.ts:Context.#newResponse");
      expect(names.some((n) => n.startsWith("src/jsx/context.ts:"))).toBe(false);
      expect(sel.testAnchors[0]?.path).toBe("src/context.test.ts");

      // Tight budget test: read_ledger must never contain lines absent from final formatted output
      const tight = eng.selectContext({
        task: "Inspect `Context.bigMethod` carefully.",
        sessionId: "s-tight",
        budget: 650,
      });
      const fmt = formatSelectedContext(tight, 650);
      const deliveredLines = new Set<number>();
      for (const ln of fmt.split("\n")) {
        const m = ln.match(/^(\d+): /);
        if (m) deliveredLines.add(Number(m[1]));
      }
      const ledger = eng.getReadLedger("s-tight");
      for (const entry of ledger) {
        for (let ln = entry.lineStart; ln <= entry.lineEnd; ln++) {
          expect(deliveredLines.has(ln)).toBe(true);
        }
      }
    } finally {
      eng.close();
      rmSync(collisionRoot, { recursive: true, force: true });
    }
  });

  it("evaluateCompaction honors remainingTurns and non-shrinking guards, and estimateCompactedTokens is strictly read-only", () => {
    // Near end of task (remainingTurns: 2), even 32K tokens vs 10K base should stay cached
    const late = evaluateCompaction(
      { currentTokens: 32000, estimatedCompactedTokens: 10000, epochTurns: 12, remainingTurns: 2 },
      { pricing: "anthropic_5m", horizonTurns: 8 },
    );
    expect(late.shouldCompact).toBe(false);
    expect(late.reason).toBe("stay_cached");

    // Non-shrinking (C >= N) never triggers economic_breakeven or turn_limit
    const nonShrink = evaluateCompaction(
      { currentTokens: 28000, estimatedCompactedTokens: 30000, epochTurns: 30, remainingTurns: 8 },
      { pricing: "anthropic_5m", horizonTurns: 8, hardTokenLimit: 48000 },
    );
    expect(nonShrink.shouldCompact).toBe(false);
    expect(nonShrink.reason).toBe("stay_cached");

    // Default floorTokens is 24000
    const belowFloor = evaluateCompaction(
      { currentTokens: 23000, estimatedCompactedTokens: 8000, epochTurns: 12 },
      { pricing: "anthropic_5m", horizonTurns: 8 },
    );
    expect(belowFloor.shouldCompact).toBe(false);
    expect(belowFloor.reason).toBe("stay_cached");

    // estimateCompactedTokens must not mutate turnCount, checkpointTurn, or working_set
    const ctx = engine.context("s-ro");
    ctx.init({ taskPrompt: "Keep context untouched", l3Budget: 4096 });
    ctx.focus("src/context.ts:Context.GetString");
    const beforeState = engine.store.getContextState("s-ro")!;
    const beforeActive = engine.store.listWorkingSet("s-ro", "active").map((w) => w.target);
    const est = ctx.estimateCompactedTokens({ baseOverheadTokens: 2500 });
    expect(est).toBeGreaterThan(2500);
    const afterState = engine.store.getContextState("s-ro")!;
    const afterActive = engine.store.listWorkingSet("s-ro", "active").map((w) => w.target);
    expect(afterState.turnCount).toBe(beforeState.turnCount);
    expect(afterState.checkpointTurn).toBe(beforeState.checkpointTurn);
    expect(afterActive).toEqual(beforeActive);
  });

  it("api-proxy restores verbatim reads after client compaction, skips system-reminder blocks, and isolates per-request SSE usage", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let reqCount = 0;
    const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        reqCount += 1;
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (reqCount === 1) {
          res.write(
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":40,"cache_read_input_tokens":2000,"cache_creation_input_tokens":500,"output_tokens":0}}}\n\n',
          );
          res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":15}}\n\n');
        } else {
          // Request 2 reports cache_read_input_tokens: 0 -> must NOT carry over 2000 from request 1
          res.write(
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":60,"cache_read_input_tokens":0,"cache_creation_input_tokens":300,"output_tokens":0}}}\n\n',
          );
          res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":10}}\n\n');
        }
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = await createCodemeshProxyServer(engine, {
      upstreamBaseUrl: `http://127.0.0.1:${upPort}`,
      provider: "anthropic",
      sessionId: "p-hardened",
      autoSelect: true,
      autoSelectBudget: 2500,
    }).start();

    try {
      const bigRead = Array.from({ length: 100 }, (_, i) => `const item_${i} = "payload-${i}-data";`).join("\n");

      // Request 1: <system-reminder> first block skipped; tu_r1 verbatim, tu_r2 deduped
      const r1 = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "<system-reminder>Unrelated harness note</system-reminder>" },
                { type: "text", text: "Update `GetStringOrDefault` in `src/context.ts`" },
              ],
            },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tu_r1", content: bigRead },
                { type: "tool_result", tool_use_id: "tu_r2", content: bigRead },
              ],
            },
          ],
        }),
      });
      await r1.text();

      const msg0T1 = (receivedBodies[0].messages as Array<{ content: Array<{ text: string }> }>)[0].content;
      expect(msg0T1[0].text).not.toContain("<codemesh_auto_context>");
      expect(msg0T1[1].text).toContain("<codemesh_auto_context>");
      expect(msg0T1[1].text).toContain("Context.GetString");

      const trT1 = (receivedBodies[0].messages as Array<{ content: Array<{ content: string }> }>)[1].content;
      expect(trT1[0].content).toBe(bigRead);
      expect(trT1[1].content).toContain("duplicate read");

      // Request 2: Client compacted away tu_r1; tu_r2 must now be delivered verbatim (not stuck as duplicate notice)
      const r2 = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "<system-reminder>Unrelated harness note</system-reminder>" },
                { type: "text", text: "Update `GetStringOrDefault` in `src/context.ts`" },
              ],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tu_r2", content: bigRead }],
            },
          ],
        }),
      });
      await r2.text();

      const trT2 = (receivedBodies[1].messages as Array<{ content: Array<{ content: string }> }>)[1].content;
      expect(trT2[0].content).toBe(bigRead);

      const stats = (await (await fetch(`${proxy.url}/_codemesh/stats`)).json()) as {
        lastUsage: { cacheReadTokens: number; inputTokens: number; outputTokens: number };
      };
      expect(stats.lastUsage.cacheReadTokens).toBe(0);
      expect(stats.lastUsage.inputTokens).toBe(60);
      expect(stats.lastUsage.outputTokens).toBe(10);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
