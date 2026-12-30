import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine, compressObservation } from "../src/engine/index.js";

function buildLargePytestLog(): string {
  const sections: string[] = [
    "\x1b[1m============================= test session starts ==============================\x1b[0m",
    "platform linux -- Python 3.12.0, pytest-8.4.2",
    "collected 1205 items",
    "",
  ];
  const tbPadding = "    ctx = {'state': 'running', 'payload': '" + "x".repeat(160) + "'}\n";
  for (let i = 1; i <= 24; i++) {
    sections.push(`______________________ test_terminal_summary_case_${i} ______________________`);
    sections.push(`testing/test_terminal.py:${100 + i}: in test_terminal_summary_case_${i}`);
    sections.push(tbPadding.repeat(40));
    sections.push(`E   AssertionError: expected summary line ${i} to match golden output`);
    sections.push("");
  }
  sections.push("=========================== short test summary info ============================");
  for (let i = 1; i <= 24; i++) {
    sections.push(
      `FAILED testing/test_terminal.py::test_terminal_summary_case_${i} - AssertionError: expected summary line ${i} to match golden output`,
    );
  }
  sections.push(
    "\x1b[31m============ 24 failed, 1167 passed, 14 skipped in 18.42s ============\x1b[0m",
  );
  return sections.join("\n");
}

describe("v2.5.0 Context Manager & External Observation Archive", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-v25-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "alpha.ts"),
      [
        "export function alpha(x: number): number {",
        "  const doubled = x * 2;",
        "  return doubled + 1;",
        "}",
        "",
        "export function alphaHelper(n: number): number {",
        "  return n - 1;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "beta.ts"),
      [
        "export function beta(items: string[]): string {",
        "  const lines = items.map((s, idx) => `${idx}: ${s.trim()}`);",
        "  const header = '=== BETA REPORT ===';",
        "  const footer = `total=${lines.length}`;",
        "  return [header, ...lines, footer].join('\\n');",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "large.ts"),
      Array.from({ length: 120 }, (_, i) => `export const VAL_${i + 1} = "entry-${i + 1}-padding-value-for-budget-test";`).join("\n"),
    );
    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();
  });

  afterEach(() => {
    engine?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("compresses ~180KB pytest output >98%, archives raw text under obs-0001, and retrieves slices on demand", () => {
    const raw = buildLargePytestLog();
    expect(Buffer.byteLength(raw, "utf-8")).toBeGreaterThan(150_000);

    const rec = engine.recordObservation("sess-a", {
      command: "pytest -q",
      exitCode: 1,
      rawText: raw,
    });

    expect(rec.obsId).toBe("obs-0001");
    expect(rec.kind).toBe("test_run");
    expect(rec.summaryJson.framework).toBe("pytest");
    expect(rec.summaryJson.status).toBe("failed");
    expect(rec.summaryJson.passed).toBe(1167);
    expect(rec.summaryJson.failed).toBe(24);
    expect(rec.summaryJson.skipped).toBe(14);
    expect(rec.summaryJson.archiveRef).toBe("obs-0001");
    expect(rec.summaryText).toContain("obs-0001");
    expect(rec.summaryText).not.toContain("{{OBS_ID}}");
    expect(rec.summaryText).toContain("testing/test_terminal.py");
    expect(rec.summaryBytes).toBeLessThan(2200);

    const reduction = 1 - rec.summaryBytes / rec.rawBytes;
    expect(reduction).toBeGreaterThan(0.98);

    // Retrieve exact raw lines from archive
    const slice = engine.getObservation("sess-a", "obs-0001", { lineStart: 1, maxLines: 5 });
    expect(slice).not.toBeNull();
    expect(slice!.text).toContain("test session starts");
    expect(slice!.hasMore).toBe(true);

    // Grep raw archive for a specific failure
    const match = engine.getObservation("sess-a", "obs-0001", { grep: "case_17" });
    expect(match).not.toBeNull();
    expect(match!.text).toContain("test_terminal_summary_case_17");

    // Separate session gets its own obs-0001 without PK collision
    const recB = engine.recordObservation("sess-b", {
      command: "pytest testing/test_ok.py",
      exitCode: 0,
      rawText: "=== 12 passed in 0.42s ===",
    });
    expect(recB.obsId).toBe("obs-0001");
    expect(recB.summaryJson.status).toBe("passed");
    expect(recB.summaryJson.passed).toBe(12);
  });

  it("deterministically compresses vitest, go test, cargo test, tsc, and git diff outputs", () => {
    const vitest = compressObservation({
      command: "npx vitest run",
      rawText: [
        " Test Files  1 failed | 7 passed (8)",
        "      Tests  2 failed | 45 passed (47)",
        " FAIL  tests/auth.test.ts > login > rejects invalid token",
        "AssertionError: expected 200 to be 401",
      ].join("\n"),
    });
    expect(vitest.summaryJson.framework).toBe("vitest");
    expect(vitest.summaryJson.passed).toBe(45);
    expect(vitest.summaryJson.failed).toBe(2);
    expect(vitest.summaryJson.failureGroups[0].location).toBe("tests/auth.test.ts");

    const goTest = compressObservation({
      command: "go test ./...",
      rawText: [
        "--- PASS: TestOk (0.00s)",
        "    parser_test.go:42: expected token EOF, got IDENT",
        "--- FAIL: TestParseEdge (0.01s)",
        "FAIL\tgithub.com/org/repo/pkg\t0.020s",
      ].join("\n"),
    });
    expect(goTest.summaryJson.framework).toBe("go test");
    expect(goTest.summaryJson.passed).toBe(1);
    expect(goTest.summaryJson.failed).toBe(1);
    expect(goTest.summaryJson.failureGroups[0].location).toBe("parser_test.go:42");

    const cargo = compressObservation({
      command: "cargo test",
      rawText: [
        "thread 'tests::edge_case' panicked at src/lib.rs:88:9:",
        "assertion failed: left == right",
        "test result: FAILED. 14 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out",
      ].join("\n"),
    });
    expect(cargo.summaryJson.framework).toBe("cargo test");
    expect(cargo.summaryJson.passed).toBe(14);
    expect(cargo.summaryJson.failed).toBe(1);
    expect(cargo.summaryJson.skipped).toBe(2);

    const tsc = compressObservation({
      command: "npx tsc --noEmit",
      rawText: [
        "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/a.ts(28,3): error TS2322: Type 'boolean' is not assignable to type 'number'.",
      ].join("\n"),
    });
    expect(tsc.kind).toBe("build");
    expect(tsc.summaryJson.framework).toBe("tsc");
    expect(tsc.summaryJson.errors).toBe(2);
    expect(tsc.summaryJson.failureGroups[0].count).toBe(2);

    const diff = compressObservation({
      command: "git diff",
      rawText: [
        "diff --git a/src/alpha.ts b/src/alpha.ts",
        "--- a/src/alpha.ts",
        "+++ b/src/alpha.ts",
        "@@ -1,3 +1,3 @@",
        "-  return doubled + 1;",
        "+  return doubled + 2;",
      ].join("\n"),
    });
    expect(diff.kind).toBe("diff");
    expect(diff.summaryJson.framework).toBe("git (+1 -1)");
    expect(diff.summaryJson.failureGroups[0].location).toBe("src/alpha.ts");
  });

  it("maintains byte-identical L1+L2 prefixHash across turns between checkpoints and preserves verbatim taskPrompt", () => {
    const taskPrompt =
      "Fix retry teardown behavior without breaking fixture scoping. Preserve every requirement exactly: " +
      "ALPHA_MARKER_12345 " +
      "BETA_MARKER_67890.";
    const ctx = engine.context("prefix-test");
    ctx.init({
      taskPrompt,
      systemRules: "Always keep tests green.",
      l1Budget: 768,
      l2Budget: 2048,
      l3Budget: 4096,
    });

    const b0 = ctx.build({ checkpointInterval: 4 });
    expect(b0.layer1).toContain(taskPrompt);
    expect(b0.turnCount).toBe(0);
    // Repeated build() on the same turn is idempotent.
    const b0Again = ctx.build({ checkpointInterval: 4 });
    expect(b0Again.turnCount).toBe(0);
    expect(b0Again.prefixHash).toBe(b0.prefixHash);
    expect(b0Again.fullText).toBe(b0.fullText);

    // Turns 1..3: add decision, subtask, focus — prefixHash stays identical while L3 surfaces deltas.
    ctx.addEntry("decision", "Use deterministic checkpoint boundaries");
    const b1 = ctx.build({ checkpointInterval: 4 });
    expect(b1.turnCount).toBe(1);
    expect(b1.prefixHash).toBe(b0.prefixHash);
    expect(b1.layer3).toContain("Use deterministic checkpoint boundaries");

    const sub = ctx.addEntry("subtask", "Wire alpha helper");
    const b2 = ctx.build({ checkpointInterval: 4 });
    expect(b2.turnCount).toBe(2);
    expect(b2.prefixHash).toBe(b0.prefixHash);
    expect(b2.layer3).toContain("Wire alpha helper");

    ctx.completeEntry(sub.entryId, "done");
    const b3 = ctx.build({ checkpointInterval: 4 });
    expect(b3.turnCount).toBe(3);
    expect(b3.prefixHash).toBe(b0.prefixHash);
    expect(b3.layer3).toContain("subtask:done");

    // Turn 4 triggers checkpoint at interval=4: L2 updates, prefixHash rotates, L1 stays unchanged.
    ctx.addEntry("rejected", "LLM summarization on every turn");
    const b4 = ctx.build({ checkpointInterval: 4 });
    expect(b4.turnCount).toBe(4);
    expect(b4.checkpointedThisBuild).toBe(true);
    expect(b4.checkpointTurn).toBe(4);
    expect(b4.layer1).toBe(b0.layer1);
    expect(b4.prefixHash).not.toBe(b0.prefixHash);
    expect(b4.layer2).toContain("Use deterministic checkpoint boundaries");
    expect(b4.layer2).toContain("[done #");
    expect(b4.layer2).toContain("LLM summarization on every turn");
    expect(b4.layer3).not.toContain("## Updates Since Checkpoint");
  });

  it("handles LRU eviction, pinning, huge single-item clipping, MVCC staleness detection, and rehydration", () => {
    const ctx = engine.context("ws-test");
    ctx.init({
      taskPrompt: "Refactor alpha and beta safely",
      l1Budget: 2048,
      l2Budget: 2048,
      l3Budget: 1200,
    });

    // Focus large item alone first: must be clipped rather than auto-evicted.
    ctx.focus("src/large.ts");
    const bLarge = ctx.build();
    expect(bLarge.stats.activeWorkingSet).toContain("src/large.ts");
    expect(bLarge.stats.autoEvicted).toHaveLength(0);
    expect(bLarge.layer3).toContain("[clipped to L3 budget");
    expect(bLarge.stats.l3Bytes).toBeLessThanOrEqual(1200);

    // Explicitly evict large.ts, then pin alpha.ts and focus beta.ts + large.ts (overflow).
    expect(ctx.evict("src/large.ts")).toBe(true);
    ctx.focus("src/alpha.ts:alpha", { pinned: true });
    ctx.focus("src/beta.ts:beta");
    const bMix = ctx.build();
    expect(bMix.stats.activeWorkingSet).toContain("src/alpha.ts:alpha");
    expect(bMix.stats.activeWorkingSet).toContain("src/beta.ts:beta");

    // Force checkpoint so evicted src/large.ts is in L2, then modify src/large.ts on disk -> STALE + live tx diff!
    const bCp = ctx.build({ forceCheckpoint: true });
    expect(bCp.layer2).toContain("src/large.ts");

    writeFileSync(
      join(root, "src", "large.ts"),
      "export const VAL_1 = 'modified-on-disk';\n" +
        Array.from({ length: 10 }, (_, i) => `export const NEW_${i} = ${i};`).join("\n"),
    );

    const bStale = ctx.build();
    expect(bStale.stats.staleEvicted).toContain("src/large.ts");
    expect(bStale.layer3).toContain("[STALE: hash");
    expect(bStale.layer3).toContain("## Live MVCC Changes Since Checkpoint");
    expect(bStale.layer3).toContain("src/large.ts");

    // Re-focusing src/large.ts rehydrates it cleanly with updated content (and auto-evicts older non-pinned src/beta.ts:beta).
    ctx.focus("src/large.ts");
    const bRehydrated = ctx.build();
    expect(bRehydrated.stats.activeWorkingSet).toContain("src/alpha.ts:alpha");
    expect(bRehydrated.stats.activeWorkingSet).toContain("src/large.ts");
    expect(bRehydrated.stats.autoEvicted).toContain("src/beta.ts:beta");
    expect(bRehydrated.layer3).toContain("modified-on-disk");

    // Explicit full-file range (e.g. src/alpha.ts:1-8) must hash identically and NOT falsely report [modified since focus].
    const ctxRange = engine.context("range-freshness");
    ctxRange.init({ taskPrompt: "Inspect full-file range freshness" });
    ctxRange.focus("src/alpha.ts:1-8");
    const bRange = ctxRange.build();
    expect(bRange.layer3).toContain("### src/alpha.ts:1-8 (src/alpha.ts:L1-8)");
    expect(bRange.layer3).not.toContain("[modified since focus]");
  });

  it("exposes working obs and context CLI commands end-to-end", () => {
    const cliPath = join(process.cwd(), "dist", "cli.js");
    const run = (args: string[], input?: string) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        env: { ...process.env, CODEMESH_PROJECT_ROOT: root },
        encoding: "utf-8",
        ...(input !== undefined ? { input } : {}),
      });

    const obsRaw = JSON.parse(
      run(["obs", "record", "--session", "cli-s1", "--cmd", "pytest -q", "--exit", "1", "--json"], buildLargePytestLog()),
    ) as { obsId: string; reductionPct: number; summaryBytes: number };
    expect(obsRaw.obsId).toBe("obs-0001");
    expect(obsRaw.reductionPct).toBeGreaterThan(98);

    const obsSlice = JSON.parse(run(["obs", "get", "obs-0001", "--session", "cli-s1", "--grep", "case_3", "--json"])) as {
      text: string;
    };
    expect(obsSlice.text).toContain("test_terminal_summary_case_3");

    const obsList = JSON.parse(run(["obs", "list", "--session", "cli-s1", "--json"])) as Array<{ obsId: string }>;
    expect(obsList).toHaveLength(1);

    run(["context", "init", "--session", "cli-s1", "--task", "Fix summary regression"]);
    run(["context", "add", "--session", "cli-s1", "--kind", "decision", "Keep summary deterministic"]);
    run(["context", "focus", "--session", "cli-s1", "src/alpha.ts:alpha", "--pin"]);
    const built = JSON.parse(run(["context", "build", "--session", "cli-s1", "--json"])) as {
      prefixHash: string;
      layer1: string;
      layer3: string;
      stats: { activeWorkingSet: string[]; recentObservations: string[] };
    };
    expect(built.prefixHash).toMatch(/^[0-9a-f]{64}$/);
    expect(built.layer1).toContain("Fix summary regression");
    expect(built.layer3).toContain("Keep summary deterministic");
    expect(built.layer3).toContain("obs-0001");
    expect(built.stats.activeWorkingSet).toContain("src/alpha.ts:alpha");
    expect(built.stats.recentObservations).toContain("obs-0001");
  });
});
