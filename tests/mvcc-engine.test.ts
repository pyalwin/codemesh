import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";

function writeWithBump(filePath: string, content: string, bumpSeconds: number): void {
  writeFileSync(filePath, content, "utf-8");
  const t = new Date(Date.now() + bumpSeconds * 1000);
  utimesSync(filePath, t, t);
}

describe("MVCC + CAS CodeMeshEngine", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-mvcc-"));
    writeFileSync(
      join(root, "math.ts"),
      [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function multiply(a: number, b: number): number {",
        "  return a * b;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "app.ts"),
      [
        'import { add } from "./math.js";',
        "",
        "export function run(): number {",
        "  return add(2, 3);",
        "}",
      ].join("\n"),
    );
    engine = new CodeMeshEngine({ projectRoot: root });
  });

  afterEach(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("provides MVCC snapshot isolation (asOfTx) across edits and deletions", () => {
    const tx1 = engine.sync();
    expect(tx1.txId).toBe(1);
    expect(tx1.changed).toBe(true);
    expect(tx1.filesAdded).toBe(2);

    // Zero-change sync creates NO new transaction
    const noop = engine.sync();
    expect(noop.changed).toBe(false);
    expect(noop.txId).toBe(1);

    // Edit math.ts -> tx 2
    writeWithBump(
      join(root, "math.ts"),
      [
        "// header comment",
        "// second comment",
        "export function add(a: number, b: number): number {",
        "  return a + b + 1;",
        "}",
        "",
        "export function multiply(a: number, b: number): number {",
        "  return a * b;",
        "}",
      ].join("\n"),
      2,
    );
    const tx2 = engine.sync();
    expect(tx2.txId).toBe(2);
    expect(tx2.filesModified).toBe(1);

    // Delete app.ts -> tx 3
    unlinkSync(join(root, "app.ts"));
    const tx3 = engine.sync();
    expect(tx3.txId).toBe(3);
    expect(tx3.filesDeleted).toBe(1);

    // Historical snapshot tx=1 still sees both files and original line numbers!
    expect(engine.store.getFiles(1).map((f) => f.path)).toEqual(["app.ts", "math.ts"]);
    const addAtTx1 = engine.store.getSymbolById("symbol:math.ts:add", 1);
    const addAtTx2 = engine.store.getSymbolById("symbol:math.ts:add", 2);
    expect(addAtTx1?.lineStart).toBe(1);
    expect(addAtTx2?.lineStart).toBe(3);

    // Live HEAD (tx=3) sees only math.ts
    expect(engine.store.getFiles().map((f) => f.path)).toEqual(["math.ts"]);
  });

  it("distinguishes MODIFIED bodies from MOVED line shifts in MVCC structural diff", () => {
    const tx1 = engine.sync();
    expect(tx1.txId).toBe(1);

    // Shift `multiply` down by 3 lines (body unchanged), modify `add`, add `subtract`
    writeWithBump(
      join(root, "math.ts"),
      [
        "// shift 1",
        "// shift 2",
        "// shift 3",
        "export function add(a: number, b: number): number {",
        "  return a + b + 10;",
        "}",
        "",
        "export function multiply(a: number, b: number): number {",
        "  return a * b;",
        "}",
        "",
        "export function subtract(a: number, b: number): number {",
        "  return a - b;",
        "}",
      ].join("\n"),
      2,
    );

    const diff = engine.txDiff({ sinceTx: 1 });
    expect(diff.toTx).toBe(2);
    expect(diff.summary).toEqual({
      filesChanged: 1,
      added: 1,
      modified: 1,
      moved: 1,
      deleted: 0,
    });

    const byName = new Map(diff.symbols.map((s) => [s.name, s]));
    expect(byName.get("add")?.status).toBe("modified");
    expect(byName.get("multiply")?.status).toBe("moved");
    expect(byName.get("multiply")?.oldSpan).toEqual([5, 7]);
    expect(byName.get("multiply")?.newSpan).toEqual([8, 10]);
    expect(byName.get("subtract")?.status).toBe("added");
  });

  it("hits immutable CAS cache with 0 re-parses when reverting an edit", () => {
    const original = [
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
      "export function multiply(a: number, b: number): number {",
      "  return a * b;",
      "}",
    ].join("\n");

    const tx1 = engine.sync();
    expect(tx1.casMisses).toBe(2);
    expect(tx1.casHits).toBe(0);

    // Modify -> CAS miss
    writeWithBump(join(root, "math.ts"), original.replace("a + b", "a + b + 42"), 2);
    const tx2 = engine.sync();
    expect(tx2.casMisses).toBe(1);
    expect(tx2.casHits).toBe(0);

    // Revert back to original -> 100% CAS HIT, 0 Tree-sitter re-parses!
    writeWithBump(join(root, "math.ts"), original, 4);
    const tx3 = engine.sync();
    expect(tx3.txId).toBe(3);
    expect(tx3.casHits).toBe(1);
    expect(tx3.casMisses).toBe(0);
  });

  it("preserves hash-pinned memory notes across line shifts, flags stale on body edit, and restores on revert", () => {
    const original = [
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
      "export function multiply(a: number, b: number): number {",
      "  return a * b;",
      "}",
    ].join("\n");

    engine.sync();
    const pinned = engine.pin({ target: "math.ts:multiply", note: "Pure multiplication without overflow check" });
    expect(pinned.status).toBe("pinned");

    // 1. Shift multiply down -> bodyHash identical -> note stays FRESH
    const shifted = `\n\n// comment\n${original}`;
    writeWithBump(join(root, "math.ts"), shifted, 2);
    const notesAfterShift = engine.notes({ path: "math.ts" });
    expect(notesAfterShift.notes[0].freshness).toBe("fresh");

    // 2. Mutate multiply body -> note turns STALE (never cascade-deleted!)
    const mutated = shifted.replace("a * b", "a * b * 2");
    writeWithBump(join(root, "math.ts"), mutated, 4);
    const notesAfterMutate = engine.notes({ path: "math.ts" });
    expect(notesAfterMutate.notes[0].freshness).toBe("stale");
    expect(notesAfterMutate.notes[0].staleSinceTx).toBe(3);

    // 3. Revert back -> note automatically RESTORED to fresh!
    writeWithBump(join(root, "math.ts"), original, 6);
    const diffBack = engine.txDiff({ sinceTx: 3 });
    expect(diffBack.notes.some((n) => n.status === "restored")).toBe(true);
    expect(engine.notes({ path: "math.ts" }).notes[0].freshness).toBe("fresh");
  });

  it("re-links dependent edges incrementally when a target symbol is renamed", () => {
    engine.sync();
    const gBefore = engine.graph({ target: "app.ts:run", direction: "out", depth: 1 });
    expect(gBefore.outgoing.some((h) => h.name === "add" && h.confidence === "resolved")).toBe(true);

    // Rename `add` -> `sum` in math.ts (without touching app.ts)
    writeWithBump(
      join(root, "math.ts"),
      [
        "export function sum(a: number, b: number): number {",
        "  return a + b;",
        "}",
      ].join("\n"),
      2,
    );

    const gAfter = engine.graph({ target: "app.ts:run", direction: "out", depth: 1 });
    expect(gAfter.outgoing.some((h) => h.name === "add")).toBe(false);
    // Historical tx=1 still preserves the old edge!
    const gHistorical = engine.graph({ target: "app.ts:run", direction: "out", depth: 1, asOfTx: 1 });
    expect(gHistorical.outgoing.some((h) => h.name === "add")).toBe(true);
  });

  it("respects active session xmin-horizon during MVCC garbage collection", () => {
    engine.sync(); // tx 1
    engine.touchSession("agent-A", 1);

    for (let i = 2; i <= 5; i++) {
      writeWithBump(
        join(root, "math.ts"),
        `export function add(a: number, b: number): number {\n  return a + b + ${i};\n}\n`,
        i * 2,
      );
      engine.sync();
    }
    expect(engine.store.getHeadTx()).toBe(5);

    // GC with keepLastTx=1 must NOT prune tx=1 because agent-A is still active at tx=1
    const gcHeld = engine.gc(1);
    expect(gcHeld.activeSessionFloorTx).toBe(1);
    expect(gcHeld.horizonTx).toBe(0);
    expect(engine.store.getFile("math.ts", 1)).not.toBeNull();

    // Once agent-A closes its session, GC safely prunes dead versions <= tx 4
    engine.closeSession("agent-A");
    const gcFreed = engine.gc(1);
    expect(gcFreed.horizonTx).toBe(4);
    expect(gcFreed.prunedFiles).toBeGreaterThan(0);
    expect(gcFreed.prunedSymbols).toBeGreaterThan(0);
    // Live HEAD (tx=5) remains intact
    expect(engine.store.getFile("math.ts")).not.toBeNull();
  });
});
