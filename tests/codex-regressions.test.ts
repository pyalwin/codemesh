import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";
import { formatGraph, formatLocate, formatTxDiff } from "../src/format/compact-text.js";

const dirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "codemesh-codex-reg-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Codex audit regressions (correctness + turn economics)", () => {
  it("Bug #1: pinned asOfTx locate never leaks unsynced disk edits and reports incomplete search", () => {
    const root = makeRepo({
      "b.ts": "export function foo() {\n  return 1;\n}\n",
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();
    const pinnedTx = engine.store.getHeadTx();

    // Unsynced edit on disk after pinnedTx
    writeFileSync(join(root, "b.ts"), "export function foo() {\n  return 999;\n}\n", "utf-8");

    const pinnedHit = engine.locate({ query: "return 999", asOfTx: pinnedTx });
    expect(pinnedHit.references).toEqual([]);
    expect(pinnedHit.referencesIncomplete).toBe(true);
    expect(pinnedHit.skippedStaleFiles).toBe(1);
    expect(formatLocate(pinnedHit)).toContain("incomplete body search");

    // After syncing, live query finds return 999 cleanly
    engine.sync();
    const liveHit = engine.locate({ query: "return 999" });
    expect(liveHit.references.length).toBe(1);
    expect(liveHit.references[0].enclosingSymbol?.name).toBe("foo");
    expect(liveHit.referencesIncomplete).toBeUndefined();

    // Historical asOfTx (< headTx) skips disk search cleanly without leaking new literal
    const histHit = engine.locate({ query: "return 999", asOfTx: pinnedTx });
    expect(histHit.references).toEqual([]);
    expect(histHit.referencesIncomplete).toBe(true);
    engine.close();
  });

  it("Bug #2: adding a previously missing imported file invalidates and re-links its importers", () => {
    const root = makeRepo({
      "a.ts": "import { foo } from './b';\nexport function run() { return foo(); }\n",
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();
    expect(engine.graph({ target: "a.ts:run", direction: "out" }).outgoing).toEqual([]);

    // Now create b.ts and incrementally sync
    writeFileSync(join(root, "b.ts"), "export function foo() { return 1; }\n", "utf-8");
    engine.sync();

    const incOutgoing = engine.graph({ target: "a.ts:run", direction: "out" }).outgoing.map((h) => h.name);
    expect(incOutgoing).toEqual(["foo"]);

    // Verify parity with a clean index
    const clean = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    clean.sync();
    const cleanOutgoing = clean.graph({ target: "a.ts:run", direction: "out" }).outgoing.map((h) => h.name);
    expect(incOutgoing).toEqual(cleanOutgoing);

    engine.close();
    clean.close();
  });

  it("Bug #3: CAS parse cache keys by language + parser version (renaming .ts -> .py never reuses TS facts)", () => {
    const root = makeRepo({
      "same.ts": "x = 1\n",
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();
    expect(engine.store.getFile("same.ts")?.language).toBe("typescript");

    renameSync(join(root, "same.ts"), join(root, "same.py"));
    const res = engine.sync();
    expect(res.casHits).toBe(0);
    expect(res.casMisses).toBe(1);
    expect(engine.store.getFile("same.py")?.language).toBe("python");
    engine.close();
  });

  it("Bug #4: Go method receiver calls resolve c.Error(err) and same-package sibling methods as resolved edges", () => {
    const root = makeRepo({
      "context.go": `package gin

type Error struct {
	Err error
}

type Context struct {
	Errors []*Error
}

func (c *Context) AbortWithStatus(code int) {
	c.Abort()
}

func (c *Context) AbortWithError(code int, err error) *Error {
	c.AbortWithStatus(code)
	return c.Error(err)
}

func (c *Context) Error(err error) *Error {
	if err == nil {
		panic("err is nil")
	}
	return &Error{Err: err}
}
`,
      "context_abort.go": `package gin

func (c *Context) Abort() {}
`,
    });

    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const g = engine.graph({ target: "context.go:Context.AbortWithError", direction: "out", depth: 2 });
    expect(g.status).toBe("ok");

    const byName = new Map(g.outgoing.map((h) => [h.name, h]));
    expect(byName.has("Context.AbortWithStatus")).toBe(true);
    expect(byName.get("Context.AbortWithStatus")?.confidence).toBe("resolved");
    expect(byName.has("Context.Error")).toBe(true);
    expect(byName.get("Context.Error")?.confidence).toBe("resolved");
    // Multi-file same-package Go receiver call (`c.Abort()` in context_abort.go)
    expect(byName.has("Context.Abort")).toBe(true);
    expect(byName.get("Context.Abort")?.confidence).toBe("resolved");
    engine.close();
  });

  it("Phase 2: batched locate queries resolve multiple symbols and literals in one call", () => {
    const root = makeRepo({
      "fields.py": `class FieldInfo:
    def __init__(self, default=None, default_factory=None):
        if default is not None and default_factory is not None:
            raise TypeError("cannot specify both default and default_factory")

    def get_default(self):
        return None
`,
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const out = engine.locate({
      queries: ["FieldInfo.get_default", "cannot specify both default and default_factory"],
      path: "fields.py",
    });
    expect(out.batch?.length).toBe(2);
    expect(out.batch?.[0].definitions[0]?.name).toBe("FieldInfo.get_default");
    expect(out.batch?.[1].references[0]?.enclosingSymbol?.name).toBe("FieldInfo.__init__");

    const text = formatLocate(out);
    expect(text).toContain("locate batch (2 queries)");
    expect(text).toContain("FieldInfo.get_default");
    expect(text).toContain("FieldInfo.__init__");
    engine.close();
  });

  it("Phase 2: graph clamps depth > 3 gracefully and prefers concrete implementation over @overload stubs", () => {
    const root = makeRepo({
      "fields.py": `from typing import Any, Literal, overload

def resolve_default():
    return 42

class FieldInfo:
    @overload
    def get_default(self, *, call_default_factory: Literal[True]) -> Any: ...

    @overload
    def get_default(self, *, call_default_factory: Literal[False] = ...) -> Any: ...

    def get_default(self, *, call_default_factory: bool = False) -> Any:
        if call_default_factory:
            return resolve_default()
        return None
`,
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const g = engine.graph({ target: "FieldInfo.get_default", direction: "out", depth: 5 });
    expect(g.status).toBe("ok");
    expect(g.clampedDepthFrom).toBe(5);
    expect(g.overloadsSkipped).toBe(2);
    expect(g.outgoing.map((h) => h.name)).toContain("resolve_default");

    const txt = formatGraph(g);
    expect(txt).toContain("depth clamped 5->3");
    expect(txt).toContain("2 overload stubs skipped");
    engine.close();
  });

  it("Phase 2: txDiff attaches bounded inline bodyPreview for small modified symbols and respects includeBody=false", () => {
    const root = makeRepo({
      "ctx.go": `package gin

type Context struct{}

func (c *Context) MustGet(key string) any {
	panic("missing")
}

func (c *Context) KeepUnchanged() int {
	return 1
}
`,
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    const tx1 = engine.sync().txId;

    writeFileSync(
      join(root, "ctx.go"),
      `package gin

// shift comment 1
// shift comment 2
type Context struct{}

func (c *Context) MustGet(key string) any {
	return nil
}

func (c *Context) KeepUnchanged() int {
	return 1
}
`,
      "utf-8",
    );
    engine.sync();

    const diff = engine.txDiff({ sinceTx: tx1 });
    const mod = diff.symbols.find((s) => s.name === "Context.MustGet");
    expect(mod?.status).toBe("modified");
    expect(mod?.bodyPreview).toContain("return nil");

    const formatted = formatTxDiff(diff);
    expect(formatted).toContain("| ");
    expect(formatted).toContain("return nil");

    const diffNoBody = engine.txDiff({ sinceTx: tx1, includeBody: false });
    expect(diffNoBody.symbols.find((s) => s.name === "Context.MustGet")?.bodyPreview).toBeUndefined();
    engine.close();
  });

  it("Python package submodule imports (from ._internal import _fields) resolve module-qualified calls", () => {
    const root = makeRepo({
      "pkg/__init__.py": "",
      "pkg/_internal/__init__.py": "",
      "pkg/_internal/_fields.py": "def resolve_default_value(default=None):\n    return default\n",
      "pkg/fields.py": `from ._internal import _fields

class FieldInfo:
    def get_default(self):
        return _fields.resolve_default_value()
`,
    });
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const g = engine.graph({ target: "pkg/fields.py:FieldInfo.get_default", direction: "out", depth: 2 });
    expect(g.status).toBe("ok");
    const hit = g.outgoing.find((h) => h.name === "resolve_default_value");
    expect(hit).toBeDefined();
    expect(hit?.path).toBe("pkg/_internal/_fields.py");
    expect(hit?.confidence).toBe("resolved");
    engine.close();
  });
});
