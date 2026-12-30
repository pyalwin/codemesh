import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";
import { formatGraph, formatInvestigate, formatLocate, formatOutline } from "../src/format/compact-text.js";

describe("Phase 1 & 2 review fixes: execution semantics, graph safety, budgets, and investigate", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-p1p2-"));
  });

  afterEach(() => {
    engine?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("suppresses container-method inference (reports.append -> _NodeReporter.append), stops BFS at inferred edges, and propagates path confidence", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "junitxml.py"),
      [
        "class _NodeReporter:",
        "    def append(self, item):",
        "        return helper_leaf(item)",
        "",
        "def helper_leaf(x):",
        "    return x",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "target.py"),
      [
        "class UniqueWorker:",
        "    def specialized_action(self):",
        "        return downstream_real()",
        "",
        "def downstream_real():",
        "    return 42",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "runner.py"),
      [
        "def run_all(reports, worker):",
        "    reports.append(1)",
        "    return worker.specialized_action()",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // 1. Container method `reports.append(1)` must NEVER infer `_NodeReporter.append`
    const calls = engine.store.getEdges({ fromId: "symbol:src/runner.py:run_all", types: ["calls"] });
    expect(calls.some((e) => e.toId.includes("_NodeReporter.append"))).toBe(false);

    // 2. Speculative `inferred` edge (`worker.specialized_action`) appears at depth 1,
    //    but MUST NOT expand to `downstream_real` by default
    const defaultGraph = engine.graph({ target: "src/runner.py:run_all", direction: "out", depth: 2 });
    expect(defaultGraph.outgoing.map((h) => `${h.name}:${h.confidence}`)).toEqual([
      "UniqueWorker.specialized_action:inferred",
    ]);

    // 3. When `expandInferred: true`, downstream hop inherits `inferred` path confidence (never `resolved`!)
    const expandedGraph = engine.graph({
      target: "src/runner.py:run_all",
      direction: "out",
      depth: 2,
      expandInferred: true,
    });
    expect(expandedGraph.outgoing.map((h) => `${h.name}:d${h.depth}:${h.confidence}`)).toEqual([
      "UniqueWorker.specialized_action:d1:inferred",
      "downstream_real:d2:inferred",
    ]);
  });

  it("preserves multiple callsites + enclosing conditions and renders true DFS parent trees in formatGraph", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "runner.py"),
      [
        "def leaf_under_a():",
        "    return 1",
        "",
        "def call_and_report(item, when):",
        "    return leaf_under_a()",
        "",
        "def finalize_item(item):",
        "    return None",
        "",
        "def runtestprotocol(item, setuponly=False):",
        "    rep = call_and_report(item, 'setup')",
        "    if rep.passed and not setuponly:",
        "        call_and_report(item, 'call')",
        "    call_and_report(item, 'teardown')",
        "    finalize_item(item)",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const g = engine.graph({ target: "src/runner.py:runtestprotocol", direction: "out", depth: 2 });
    const carHop = g.outgoing.find((h) => h.name === "call_and_report");
    expect(carHop).toBeDefined();
    expect(carHop!.callsites).toEqual([
      { line: 11 },
      { line: 13, condition: "if rep.passed and not setuponly" },
      { line: 14 },
    ]);

    const rendered = formatGraph(g);
    // All 3 callsites + enclosing condition rendered
    expect(rendered).toContain("3 callsites: @L11, @L13 [if rep.passed and not setuponly], @L14");

    // True DFS tree: `leaf_under_a` MUST appear immediately after `call_and_report` (its real parent),
    // BEFORE sibling `finalize_item` — never visually underneath `finalize_item`!
    const lines = rendered.split("\n");
    const idxCar = lines.findIndex((l) => l.includes("function call_and_report"));
    const idxLeaf = lines.findIndex((l) => l.includes("function leaf_under_a"));
    const idxFin = lines.findIndex((l) => l.includes("function finalize_item"));
    expect(idxCar).toBeGreaterThan(-1);
    expect(idxLeaf).toBe(idxCar + 1);
    expect(idxFin).toBeGreaterThan(idxLeaf);
  });

  it("invalidates stale incremental inferred edges when a second class adds an identically named method", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "alpha.py"),
      [
        "class Alpha:",
        "    def frobnicate(self):",
        "        return 1",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "caller.py"),
      [
        "def invoke(obj):",
        "    return obj.frobnicate()",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // Initially unique -> inferred edge exists
    const before = engine.store.getEdges({ fromId: "symbol:src/caller.py:invoke", types: ["calls"] });
    expect(before.map((e) => `${e.toId}:${e.confidence}`)).toEqual(["symbol:src/alpha.py:Alpha.frobnicate:inferred"]);

    // Add second class with same method name -> incremental sync must invalidate the now-ambiguous inferred edge!
    writeFileSync(
      join(root, "src", "beta.py"),
      [
        "class Beta:",
        "    def frobnicate(self):",
        "        return 2",
      ].join("\n"),
    );
    engine.sync();

    const after = engine.store.getEdges({ fromId: "symbol:src/caller.py:invoke", types: ["calls"] });
    expect(after).toEqual([]);
  });

  it("fixes all 4 locate & outline budgeting/completeness bugs (fair batch budget, strict --limit 1, outline missing symbol, honest rg cap)", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    const manyMatches = [
      "def alpha_sym():",
      "    return 1",
      "def beta_sym():",
      "    return 2",
      "def gamma_sym():",
      "    return 3",
      "def delta_sym():",
      "    return 4",
      "def epsilon_sym():",
      "    return 5",
      "def many_refs():",
      ...Array.from({ length: 18 }, (_, i) => `    x_${i} = "NEEDLE_TOKEN_${i}"`),
      "    return x_0",
    ].join("\n");
    writeFileSync(join(root, "src", "mod.py"), manyMatches);
    writeFileSync(
      join(root, "src", "dup.py"),
      [
        "def alpha_sym():",
        "    return 10",
        "def beta_sym():",
        "    return 20",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // 1. Batched locate with limit=1 returns at most 1 definition per query (never 2!)
    const lim1 = engine.locate({ queries: ["alpha_sym", "beta_sym"], limit: 1, includeReferences: false });
    expect(lim1.batch).toHaveLength(2);
    expect(lim1.batch![0].definitions).toHaveLength(1);
    expect(lim1.batch![1].definitions).toHaveLength(1);

    // 2. 5-query batch under tight 2KB budget allocates space across ALL 5 queries (none starved)
    const five = engine.locate({
      queries: ["alpha_sym", "beta_sym", "gamma_sym", "delta_sym", "epsilon_sym"],
      includeReferences: true,
    });
    const renderedFive = formatLocate(five, 2048);
    expect(Buffer.byteLength(renderedFive, "utf-8")).toBeLessThanOrEqual(2048);
    for (const q of ["alpha_sym", "beta_sym", "gamma_sym", "delta_sym", "epsilon_sym"]) {
      expect(renderedFive).toContain(`## "${q}"`);
    }

    // 3. Nonexistent outline symbol returns explicit not_found instead of whole file
    const badOutline = engine.outline({ targets: ["src/mod.py:DoesNotExist"] });
    expect(badOutline.entries[0].status).toBe("not_found");
    expect(badOutline.entries[0].missingSymbol).toBe("DoesNotExist");
    expect(badOutline.entries[0].availableSymbols).toContain("alpha_sym");
    const renderedOutline = formatOutline(badOutline);
    expect(renderedOutline).toContain("[SYMBOL NOT FOUND in src/mod.py");
    expect(renderedOutline).not.toContain("def many_refs");

    // 4. File with 18 matching reference lines marks referencesIncomplete=true honestly when capped
    const cappedRefs = engine.locate({ query: "NEEDLE_TOKEN_", limit: 10 });
    expect(cappedRefs.references).toHaveLength(10);
    expect(cappedRefs.referencesIncomplete).toBe(true);
    expect(cappedRefs.referencesNote).toContain("capped at 10 matches/file");
  });

  it("delivers source, callsites/conditions, relevant tests, unresolved calls, and MVCC session deduplication via codemesh investigate", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "testing"), { recursive: true });
    writeFileSync(
      join(root, "src", "runner.py"),
      [
        "def call_and_report(item, when):",
        "    return when",
        "",
        "def runtestprotocol(item, hook, setuponly=False):",
        "    rep = call_and_report(item, 'setup')",
        "    if rep and not setuponly:",
        "        call_and_report(item, 'call')",
        "    hook()",
        "    item.ihook.log_done()",
        "    return call_and_report(item, 'teardown')",
        "",
        "def pytest_runtest_protocol(item, hook):",
        "    return runtestprotocol(item, hook)",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "testing", "test_runner.py"),
      [
        "from src.runner import runtestprotocol",
        "",
        "def test_teardown_retry():",
        "    assert runtestprotocol(None, lambda: None)",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // First investigate in session `s1` delivers numbered source + deps + callers + relevant tests + unresolved calls
    const first = engine.investigate({
      target: "src/runner.py:runtestprotocol",
      intent: "modify",
      budget: 4000,
      sessionId: "s1",
    });
    expect(first.status).toBe("ok");
    expect(first.source?.status).toBe("fresh");
    expect(first.source?.lines?.some((l) => l.text.includes("def runtestprotocol"))).toBe(true);
    expect(first.outgoing.find((h) => h.name === "call_and_report")?.callsites).toHaveLength(3);
    expect(first.incoming.map((h) => h.name)).toContain("pytest_runtest_protocol");
    expect(first.relevantTests.map((t) => t.path)).toContain("testing/test_runner.py");
    expect(first.unresolvedCalls.some((u) => u.expression === "hook" && u.reason === "local_callback")).toBe(true);
    expect(first.unresolvedCalls.some((u) => u.expression.includes("log_done") && u.reason === "dynamic_receiver")).toBe(true);

    const text1 = formatInvestigate(first, 4000);
    expect(Buffer.byteLength(text1, "utf-8")).toBeLessThanOrEqual(4000);
    expect(text1).toContain("# Source (src/runner.py:L4-10");
    expect(text1).toContain("3 callsites: @L5, @L7 [if rep and not setuponly], @L10");
    expect(text1).toContain("# Relevant Tests");
    expect(text1).toContain("testing/test_runner.py");
    expect(text1).toContain("# Unresolved Calls");

    // Second investigate in SAME session skips redundant source delivery via MVCC read_ledger!
    const second = engine.investigate({
      target: "src/runner.py:runtestprotocol",
      sessionId: "s1",
    });
    expect(second.source?.status).toBe("unchanged_in_session");
    expect(second.source?.lines).toBeUndefined();
    const text2 = formatInvestigate(second, 4000);
    expect(text2).toContain("[UNCHANGED in session");
    expect(text2.length).toBeLessThan(text1.length);

    // After modifying the file on disk, same session detects modification and delivers updated source!
    writeFileSync(
      join(root, "src", "runner.py"),
      [
        "def call_and_report(item, when):",
        "    return when",
        "",
        "def runtestprotocol(item, hook, setuponly=False):",
        "    # updated retry logic",
        "    rep = call_and_report(item, 'setup')",
        "    if rep and not setuponly:",
        "        call_and_report(item, 'call')",
        "    hook()",
        "    item.ihook.log_done()",
        "    return call_and_report(item, 'teardown')",
        "",
        "def pytest_runtest_protocol(item, hook):",
        "    return runtestprotocol(item, hook)",
      ].join("\n"),
    );
    const third = engine.investigate({
      target: "src/runner.py:runtestprotocol",
      sessionId: "s1",
    });
    expect(third.source?.status).toBe("modified_since_session");
    expect(third.source?.lines?.some((l) => l.text.includes("# updated retry logic"))).toBe(true);
  });

  it("never hides unread source lines when budget clips an earlier session investigate call", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    const bodyLines = Array.from(
      { length: 34 },
      (_, i) => `    step_${i} = compute_step_${i}(item, ${i})  # detailed step ${i} comment`,
    );
    writeFileSync(
      join(root, "src", "long_fn.py"),
      ["def long_protocol(item):", ...bodyLines, "    return step_33"].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // Call 1 with tight budget delivers only a prefix of the 36-line function
    const r1 = engine.investigate({
      target: "src/long_fn.py:long_protocol",
      budget: 1100,
      sessionId: "review",
    });
    expect(r1.status).toBe("ok");
    expect(r1.source?.status).toBe("fresh");
    const lines1 = r1.source?.lines ?? [];
    expect(lines1.length).toBeGreaterThan(0);
    expect(lines1.length).toBeLessThan(36);
    expect(r1.source?.remainingRanges?.length).toBeGreaterThan(0);

    const text1 = formatInvestigate(r1, 1100);
    expect(Buffer.byteLength(text1, "utf-8")).toBeLessThanOrEqual(1100);
    // Every single line recorded in r1 MUST actually appear in the formatted text (zero post-hoc clipping!)
    for (const l of lines1) {
      expect(text1).toContain(`L${l.line}: `);
    }

    // Call 2 with larger budget in the SAME session MUST deliver all remaining unread lines
    const r2 = engine.investigate({
      target: "src/long_fn.py:long_protocol",
      budget: 6000,
      sessionId: "review",
    });
    expect(r2.source?.status).toBe("partial_in_session");
    const lines2 = r2.source?.lines ?? [];
    expect(lines2.length).toBe(36 - lines1.length);
    // Union of call 1 + call 2 covers every line 1..36 with zero overlap and zero gaps
    const allLineNums = [...lines1.map((l) => l.line), ...lines2.map((l) => l.line)].sort((a, b) => a - b);
    expect(allLineNums).toEqual(Array.from({ length: 36 }, (_, i) => i + 1));

    const text2 = formatInvestigate(r2, 6000);
    expect(text2).toContain("already delivered in session; showing unread");
    expect(text2).toContain("L36:     return step_33");

    // Call 3 in the SAME session now truly has 0 remaining lines -> unchanged_in_session!
    const r3 = engine.investigate({
      target: "src/long_fn.py:long_protocol",
      budget: 6000,
      sessionId: "review",
    });
    expect(r3.source?.status).toBe("unchanged_in_session");
    expect(r3.source?.lines).toBeUndefined();
  });

  it("invalidates receiver type annotations when a variable is reassigned to an unknown type", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "clients.py"),
      [
        "class Alpha:",
        "    def before(self): return 1",
        "    def execute(self): return 2",
        "",
        "class Beta:",
        "    def execute(self): return 3",
        "",
        "def get_value():",
        "    return Beta()",
        "",
        "def route(client: Alpha):",
        "    client.before()",
        "    client = get_value()",
        "    return client.execute()",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "clients.ts"),
      [
        "export class AlphaTs {",
        "  before(): number { return 1; }",
        "  execute(): number { return 2; }",
        "}",
        "export class BetaTs {",
        "  execute(): number { return 3; }",
        "}",
        "export function getValue(): any { return new BetaTs(); }",
        "export function routeTs(client: AlphaTs) {",
        "  client.before();",
        "  client = getValue();",
        "  return client.execute();",
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const pyCalls = engine.store.getEdges({ fromId: "symbol:src/clients.py:route", types: ["calls"] });
    const pyMapped = pyCalls.map((e) => `${e.toId}:${e.confidence}`);
    expect(pyMapped).toContain("symbol:src/clients.py:Alpha.before:resolved");
    expect(pyMapped).not.toContain("symbol:src/clients.py:Alpha.execute:resolved");

    const tsCalls = engine.store.getEdges({ fromId: "symbol:src/clients.ts:routeTs", types: ["calls"] });
    const tsMapped = tsCalls.map((e) => `${e.toId}:${e.confidence}`);
    expect(tsMapped).toContain("symbol:src/clients.ts:AlphaTs.before:resolved");
    expect(tsMapped).not.toContain("symbol:src/clients.ts:AlphaTs.execute:resolved");
  });

  it("adapts investigate depth, exception/cleanup paths, and failure-test ranking to --intent", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "testing"), { recursive: true });
    writeFileSync(
      join(root, "src", "teardown.py"),
      [
        "def deep_leaf():",
        "    return 1",
        "",
        "def finish_finalizer():",
        "    return deep_leaf()",
        "",
        "def teardown_exact(stack):",
        "    try:",
        "        finish_finalizer()",
        "    except Exception:",
        "        raise RuntimeError('cleanup failed')",
        "    finally:",
        "        stack.clear()",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "testing", "test_teardown.py"),
      [
        "from src.teardown import teardown_exact",
        "",
        "def test_aaa_basic_ok():",
        "    teardown_exact([])",
        "",
        "def test_zzz_multiple_teardown_failures():",
        "    teardown_exact([])",
      ].join("\n"),
    );

    writeFileSync(
      join(root, "testing", "test_teardown_extra.py"),
      [
        "def test_teardown_exact_case_one(): pass",
        "def test_teardown_exact_case_two(): pass",
        "def test_teardown_exact_case_three(): pass",
        "def test_teardown_exact_case_four(): pass",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // `understand` defaults to depth 2 so 2-hop `deep_leaf` is included
    const understand = engine.investigate({ target: "src/teardown.py:teardown_exact", intent: "understand" });
    expect(understand.outgoing.map((h) => h.name)).toContain("deep_leaf");
    expect(understand.debugPaths).toBeUndefined();

    // `debug` extracts exception/cleanup paths and ranks failure-focused test FIRST ahead of `test_aaa_basic_ok`,
    // while capping heuristic name-based `fts_match` suggestions to at most 1 per response
    const debug = engine.investigate({ target: "src/teardown.py:teardown_exact", intent: "debug" });
    expect(debug.debugPaths?.some((d) => d.kind === "handler")).toBe(true);
    expect(debug.debugPaths?.some((d) => d.kind === "error")).toBe(true);
    expect(debug.debugPaths?.some((d) => d.kind === "cleanup")).toBe(true);
    expect(debug.relevantTests[0]?.name).toBe("test_zzz_multiple_teardown_failures");
    expect(debug.relevantTests.filter((t) => t.reason === "fts_match").length).toBeLessThanOrEqual(1);

    const debugText = formatInvestigate(debug, 4096);
    expect(debugText).toContain("# Exception & Cleanup Paths");
    expect(debugText.indexOf("# Exception & Cleanup Paths")).toBeLessThan(debugText.indexOf("# Dependencies"));
    expect(debugText.indexOf("test_zzz_multiple_teardown_failures")).toBeLessThan(
      debugText.indexOf("test_aaa_basic_ok"),
    );
  });
});
