import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";
import { formatInvestigate, formatRead, formatRecordRead } from "../src/format/compact-text.js";

describe("v2.4.0 cross-tool source dedup, incremental metadata dedup, class skeletons, and batch investigate", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-v24-"));
  });

  afterEach(() => {
    engine?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("deduplicates source across codemesh read, session record-read, and investigate in the same session", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "runner.py"),
      [
        "def helper():",
        "    return 1",
        "",
        "def runtestprotocol(item):",
        "    a = helper()",
        "    b = helper()",
        "    return a + b",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // 1. Agent reads the whole file via `codemesh read --session retry`
    const read1 = engine.read({ targets: ["src/runner.py"], sessionId: "retry" });
    expect(read1.entries[0].status).toBe("fresh");
    expect(read1.entries[0].lines).toHaveLength(7);

    // 2. Subsequent `codemesh investigate` on a symbol inside that file skips re-delivering source!
    const inv1 = engine.investigate({ target: "src/runner.py:runtestprotocol", sessionId: "retry" });
    expect(inv1.source?.status).toBe("unchanged_in_session");
    expect(inv1.source?.lines).toBeUndefined();
    expect(inv1.metadataStatus).toBe("fresh");
    const inv1Text = formatInvestigate(inv1, 4096);
    expect(inv1Text).toContain("[UNCHANGED in session");
    expect(inv1Text).toContain("# Dependencies");

    // 3. Repeating `codemesh read` on an overlapping range returns unchanged_in_session!
    const read2 = engine.read({ targets: ["src/runner.py:4-7"], sessionId: "retry" });
    expect(read2.entries[0].status).toBe("unchanged_in_session");
    expect(formatRead(read2)).toContain("[UNCHANGED in session");

    // 4. External `session record-read` (e.g. after `cat`/`sed`) also deduplicates `investigate` in a fresh session!
    const rec = engine.recordExternalRead({ targets: ["src/runner.py:1-7"], sessionId: "shell-sess" });
    expect(rec.recorded[0].status).toBe("recorded");
    expect(formatRecordRead(rec)).toContain("+ src/runner.py:L1-7");

    const invShell = engine.investigate({ target: "src/runner.py:runtestprotocol", sessionId: "shell-sess" });
    expect(invShell.source?.status).toBe("unchanged_in_session");
  });

  it("deduplicates unchanged investigate metadata in the same session and re-emits when edges change", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "ops.py"),
      [
        "def step_a(val): return val + 1",
        "def step_b(val): return val * 2",
        "def step_c(val): return val - 1",
        "",
        "def workflow(item):",
        "    first = step_a(item)",
        "    second = step_c(first)",
        "    return first + second",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const first = engine.investigate({ target: "src/ops.py:workflow", sessionId: "meta1" });
    expect(first.metadataStatus).toBe("fresh");
    const t1 = formatInvestigate(first, 4096);
    expect(t1).toContain("# Dependencies");

    // Second call with identical graph/tests -> BOTH source and metadata are deduplicated!
    const second = engine.investigate({ target: "src/ops.py:workflow", sessionId: "meta1" });
    expect(second.source?.status).toBe("unchanged_in_session");
    expect(second.metadataStatus).toBe("unchanged_in_session");
    const t2 = formatInvestigate(second, 4096);
    expect(t2).toContain("# Metadata [UNCHANGED in session");
    expect(t2).not.toContain("# Dependencies");
    expect(t2.length).toBeLessThan(t1.length);

    // Edit workflow to also call `step_b` -> metadata hash changes -> fresh metadata delivered!
    writeFileSync(
      join(root, "src", "ops.py"),
      [
        "def step_a(val): return val + 1",
        "def step_b(val): return val * 2",
        "def step_c(val): return val - 1",
        "",
        "def workflow(item):",
        "    first = step_a(item)",
        "    second = step_b(first)",
        "    return first + second + step_c(second)",
      ].join("\n"),
    );
    const third = engine.investigate({ target: "src/ops.py:workflow", sessionId: "meta1" });
    expect(third.metadataStatus).toBe("modified_since_session");
    expect(third.outgoing.map((h) => h.name).sort()).toEqual(["step_a", "step_b", "step_c"]);
    expect(formatInvestigate(third, 4096)).toContain("function step_b");
  });

  it("supports --no-source, adaptive large-class skeletons (with --expand-class override), and multi-target batching", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    const methods = Array.from({ length: 16 }, (_, i) => [
      `    def method_${i}(self, x):`,
      `        """Method ${i} doc."""`,
      `        y = x + ${i}`,
      `        return y * 2`,
      "",
    ]).flat();
    writeFileSync(
      join(root, "src", "big.py"),
      ["class BigController:", '    """Large controller class."""', ...methods, "def helper_fn():", "    return 99"].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // 1. Large class (>60L) defaults to compact member skeleton instead of dumping 80+ lines
    const skel = engine.investigate({ target: "src/big.py:BigController" });
    expect(skel.source?.status).toBe("class_skeleton");
    expect(skel.source?.skeletonLines?.some((l) => l.includes("method_0"))).toBe(true);
    const skelText = formatInvestigate(skel, 4096);
    expect(skelText).toContain("# Source Skeleton");
    expect(skelText).toContain("--expand-class");

    // 2. `--expand-class` delivers actual numbered source lines
    const expanded = engine.investigate({ target: "src/big.py:BigController", expandClass: true, budget: 8000 });
    expect(expanded.source?.status).toBe("fresh");
    expect(expanded.source?.lines?.some((l) => l.text.includes("class BigController:"))).toBe(true);

    // 3. `--no-source` omits source cleanly
    const noSrc = engine.investigate({ target: "src/big.py:helper_fn", includeSource: false });
    expect(noSrc.source?.status).toBe("omitted");
    expect(formatInvestigate(noSrc, 4096)).not.toContain("# Source");

    // 4. Multi-target batch investigates both targets in one call under shared budget
    const batch = engine.investigate({
      targets: ["src/big.py:BigController", "src/big.py:helper_fn"],
      budget: 5000,
      sessionId: "batch1",
    });
    expect(batch.batch).toHaveLength(2);
    const batchText = formatInvestigate(batch, 5000);
    expect(Buffer.byteLength(batchText, "utf-8")).toBeLessThanOrEqual(5000);
    expect(batchText).toContain("investigate batch (2 targets");
    expect(batchText).toContain("BigController");
    expect(batchText).toContain("helper_fn");
  });
});
