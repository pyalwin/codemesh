import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";
import { formatGraph } from "../src/format/compact-text.js";

describe("Edge quality: typed receivers, Go same-package, and production-vs-test isolation", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-edge-quality-"));
  });

  afterEach(() => {
    engine?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves TypeScript typed parameter and `new` constructor receiver calls (even for common method names)", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "context.ts"),
      [
        "export class Context {",
        "  get(key: string): string { return key; }",
        "  json(body: unknown): string { return JSON.stringify(body); }",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "router.ts"),
      [
        "export class Router {",
        "  add(path: string): void {}",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "app.ts"),
      [
        'import { Context } from "./context";',
        'import { Router } from "./router";',
        "",
        "export function handleRequest(c: Context) {",
        '  const v = c.get("id");',
        "  return c.json({ id: v });",
        "}",
        "",
        "export function mountRoutes() {",
        "  const router = new Router();",
        '  router.add("/health");',
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const handleCalls = engine.store.getEdges({ fromId: "symbol:src/app.ts:handleRequest", types: ["calls"] });
    expect(handleCalls.map((e) => `${e.toId}:${e.confidence}`).sort()).toEqual([
      "symbol:src/context.ts:Context.get:resolved",
      "symbol:src/context.ts:Context.json:resolved",
    ]);

    const mountCalls = engine.store.getEdges({ fromId: "symbol:src/app.ts:mountRoutes", types: ["calls"] });
    expect(mountCalls.map((e) => `${e.toId}:${e.confidence}`).sort()).toContain("symbol:src/router.ts:Router.add:resolved");
  });

  it("resolves Python typed parameter and constructor/classmethod receiver calls", () => {
    mkdirSync(join(root, "pkg"), { recursive: true });
    writeFileSync(join(root, "pkg", "__init__.py"), "");
    writeFileSync(
      join(root, "pkg", "fields.py"),
      [
        "class FieldInfo:",
        "    def get_default(self):",
        "        return None",
        "",
        "class ConfigWrapper:",
        "    @classmethod",
        "    def for_model(cls):",
        "        return cls()",
        "    def validate(self):",
        "        return True",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "pkg", "schema.py"),
      [
        "from pkg.fields import FieldInfo, ConfigWrapper",
        "",
        "def inspect_field(field: FieldInfo):",
        "    cfg = ConfigWrapper.for_model()",
        "    cfg.validate()",
        "    return field.get_default()",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const calls = engine.store.getEdges({ fromId: "symbol:pkg/schema.py:inspect_field", types: ["calls"] });
    const mapped = calls.map((e) => `${e.toId}:${e.confidence}`).sort();
    expect(mapped).toContain("symbol:pkg/fields.py:FieldInfo.get_default:resolved");
    expect(mapped).toContain("symbol:pkg/fields.py:ConfigWrapper.for_model:resolved");
    expect(mapped).toContain("symbol:pkg/fields.py:ConfigWrapper.validate:resolved");
  });

  it("resolves Go typed parameters, := struct/NewX constructors, and same-package sibling calls", () => {
    mkdirSync(join(root, "web"), { recursive: true });
    writeFileSync(
      join(root, "web", "context.go"),
      [
        "package web",
        "",
        "type Context struct {}",
        "",
        "func (c *Context) Abort() {}",
        "func NewContext() *Context { return &Context{} }",
        "func formatHeader(name string) string { return name }",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "web", "handler.go"),
      [
        "package web",
        "",
        "func middleware(c *Context) {",
        '  _ = formatHeader("X-Id")',
        "  c.Abort()",
        "}",
        "",
        "func bootstrap() {",
        "  ctx := NewContext()",
        "  ctx.Abort()",
        "  other := &Context{}",
        "  other.Abort()",
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const mwCalls = engine.store.getEdges({ fromId: "symbol:web/handler.go:middleware", types: ["calls"] });
    expect(mwCalls.map((e) => `${e.toId}:${e.confidence}`).sort()).toEqual([
      "symbol:web/context.go:Context.Abort:resolved",
      "symbol:web/context.go:formatHeader:resolved",
    ]);

    const bootCalls = engine.store.getEdges({ fromId: "symbol:web/handler.go:bootstrap", types: ["calls"] });
    const bootTargets = bootCalls.map((e) => `${e.toId}:${e.confidence}`);
    expect(bootTargets).toContain("symbol:web/context.go:NewContext:resolved");
    expect(bootTargets).toContain("symbol:web/context.go:Context.Abort:resolved");
  });

  it("resolves Rust typed parameters, Type::new() locals, and Type::method() associated calls", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "glob.rs"),
      [
        "pub struct GlobBuilder;",
        "impl GlobBuilder {",
        "  pub fn new() -> GlobBuilder { GlobBuilder }",
        "  pub fn build(&self) -> bool { true }",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "lib.rs"),
      [
        "mod glob;",
        "use crate::glob::GlobBuilder;",
        "",
        "pub fn compile_param(builder: &mut GlobBuilder) -> bool {",
        "  builder.build()",
        "}",
        "",
        "pub fn compile_local() -> bool {",
        "  let mut b = GlobBuilder::new();",
        "  b.build()",
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const paramCalls = engine.store.getEdges({ fromId: "symbol:src/lib.rs:compile_param", types: ["calls"] });
    expect(paramCalls.map((e) => `${e.toId}:${e.confidence}`)).toEqual([
      "symbol:src/glob.rs:GlobBuilder.build:resolved",
    ]);

    const localCalls = engine.store.getEdges({ fromId: "symbol:src/lib.rs:compile_local", types: ["calls"] });
    expect(localCalls.map((e) => `${e.toId}:${e.confidence}`).sort()).toEqual([
      "symbol:src/glob.rs:GlobBuilder.build:resolved",
      "symbol:src/glob.rs:GlobBuilder.new:resolved",
    ]);
  });

  it("isolates production edges from test files and defaults graph to production-first with includeTests toggle", () => {
    mkdirSync(join(root, "pkg"), { recursive: true });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "pkg", "__init__.py"), "");
    writeFileSync(
      join(root, "pkg", "core.py"),
      [
        "def compute_default():",
        "    return 42",
        "",
        "def run_pipeline(fac):",
        "    # `fac` is a local callback, NOT tests/test_core.py:fac",
        "    return fac() + compute_default()",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "pkg", "caller.py"),
      [
        "from pkg.core import compute_default",
        "",
        "def prod_entry():",
        "    return compute_default()",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "tests", "test_core.py"),
      [
        "from pkg.core import compute_default",
        "",
        "def fac():",
        "    return 1",
        "",
        "def test_compute():",
        "    assert compute_default() == 42",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // 1. Production file MUST NEVER infer a call into tests/test_core.py:fac
    const pipelineCalls = engine.store.getEdges({ fromId: "symbol:pkg/core.py:run_pipeline", types: ["calls"] });
    expect(pipelineCalls.some((e) => e.toPath.startsWith("tests/"))).toBe(false);
    expect(pipelineCalls.map((e) => e.toId)).toEqual(["symbol:pkg/core.py:compute_default"]);

    // 2. Default graph on production symbol hides test callers and reports omittedTestHops
    const prodGraph = engine.graph({ target: "pkg/core.py:compute_default", direction: "in", depth: 1 });
    expect(prodGraph.status).toBe("ok");
    expect(prodGraph.incoming.map((h) => h.path).sort()).toEqual(["pkg/caller.py", "pkg/core.py"]);
    expect(prodGraph.omittedTestHops).toBe(1);
    const formatted = formatGraph(prodGraph);
    expect(formatted).toContain("1 test hop omitted; includeTests=true to show");

    // 3. With includeTests=true, production callers are ranked BEFORE test callers
    const fullGraph = engine.graph({
      target: "pkg/core.py:compute_default",
      direction: "in",
      depth: 1,
      includeTests: true,
    });
    expect(fullGraph.omittedTestHops).toBeUndefined();
    expect(fullGraph.incoming.map((h) => h.path)).toEqual(["pkg/caller.py", "pkg/core.py", "tests/test_core.py"]);

    // 4. Querying a test symbol directly shows its test/prod edges without requiring includeTests
    const testGraph = engine.graph({ target: "tests/test_core.py:test_compute", direction: "out", depth: 1 });
    expect(testGraph.outgoing.map((h) => h.nodeId)).toContain("symbol:pkg/core.py:compute_default");
  });
});
