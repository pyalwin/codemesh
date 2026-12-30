import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CodeMeshEngine, compressObservation } from "../src/engine/index.js";
import { formatInvestigate } from "../src/format/compact-text.js";

let root: string;
let engine: CodeMeshEngine;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "managed-test-"));
  writeFileSync(
    join(root, "app.py"),
    "def target(): return 1\n" +
      Array.from({ length: 14 }, (_, i) => `def consumer${i}(): return target()`).join("\n"),
  );
  engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
});
afterEach(() => {
  engine.close();
  rmSync(root, { recursive: true, force: true });
});

test("quiet outer pytest run wins over nested logs, even via a launcher", () => {
  const rawText =
    "==== 1 failed in 0.43s ====\nFAILED test_a.py::test_x\n" +
    "24 failed, 1167 passed, 14 skipped, 4 xfailed in 181.51s (0:03:01)\n";
  expect(compressObservation({ rawText, command: "./pt -q", exitCode: 1 }).summaryJson).toMatchObject({
    framework: "pytest",
    passed: 1167,
    failed: 24,
    skipped: 14,
    status: "failed",
  });
  expect(compressObservation({ rawText: "3 passed in 0.12s", exitCode: 2 }).summaryJson.status).toBe("error");
});

test("growing the investigate budget exposes clipped callers", () => {
  const get = (budget: number) =>
    formatInvestigate(
      engine.investigate({
        target: "app.py:target",
        sessionId: "s",
        budget,
      }),
      budget,
    );
  expect(get(650)).toContain("omitted");
  expect(get(8192)).toContain("consumer13");
  expect(get(8192)).toContain("UNCHANGED");
});

test("after a rename never show another symbol under the old header", () => {
  const ctx = engine.context("test");
  ctx.init({ taskPrompt: "Check source" });
  ctx.focus("app.py:target", { pinned: true });
  writeFileSync(join(root, "app.py"), "def replacement(): return 999\n");
  const built = ctx.build();
  expect(built.layer3).toContain("symbol removed or renamed");
  expect(built.layer3).not.toContain("def replacement(): return 999");
  expect(built.stats.activeWorkingSet).not.toContain("app.py:target");
});

test("checkpoint keeps constraints ahead of older decisions and rejects overflow", () => {
  const ctx = engine.context("test");
  ctx.init({ taskPrompt: "Check constraints" });
  for (let i = 0; i < 5; i++) ctx.addEntry("decision", "x".repeat(900));
  ctx.addEntry("constraint", "Do not modify release files");
  expect(ctx.build().layer2).toContain("Do not modify release files");
  ctx.addEntry("constraint", "x".repeat(5000));
  expect(() => ctx.checkpoint({ force: true })).toThrow("Active constraints");
});
