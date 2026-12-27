import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";

describe("Multi-language import, extends, and receiver-aware call resolution", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-lang-"));
  });

  afterEach(() => {
    engine?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves Python package imports, relative imports, class inheritance, and self calls", () => {
    mkdirSync(join(root, "pkg", "core"), { recursive: true });
    writeFileSync(join(root, "pkg", "__init__.py"), "");
    writeFileSync(join(root, "pkg", "core", "__init__.py"), "");
    writeFileSync(
      join(root, "pkg", "core", "base.py"),
      [
        "class BaseValidator:",
        '    """Base validator for all schemas."""',
        "    def check(self, value):",
        "        return value is not None",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "pkg", "core", "helpers.py"),
      [
        "def normalize_key(key: str) -> str:",
        '    """Normalize field alias keys."""',
        "    return key.strip().lower()",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "pkg", "model.py"),
      [
        "from pkg.core.base import BaseValidator",
        "from pkg.core.helpers import normalize_key as norm",
        "",
        "class FieldValidator(BaseValidator):",
        '    """Validates individual fields."""',
        "    def run(self, key: str, value):",
        "        clean = norm(key)",
        "        return self.check(value) and bool(clean)",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    // Real non-relative Python imports resolved!
    const imports = engine.store.getEdges({ fromPath: "pkg/model.py", types: ["imports"] });
    expect(imports.map((e) => e.toPath).sort()).toEqual(["pkg/core/base.py", "pkg/core/helpers.py"]);

    // Real `extends` edge emitted!
    const extendsEdges = engine.store.getEdges({ fromPath: "pkg/model.py", types: ["extends"] });
    expect(extendsEdges).toHaveLength(1);
    expect(extendsEdges[0].toId).toBe("symbol:pkg/core/base.py:BaseValidator");
    expect(extendsEdges[0].confidence).toBe("resolved");

    // Alias-bound call (`norm` -> `normalize_key`) AND inherited `self.check` resolved!
    const calls = engine.store.getEdges({ fromId: "symbol:pkg/model.py:FieldValidator.run", types: ["calls"] });
    const callees = calls.map((c) => `${c.toId}:${c.confidence}`).sort();
    expect(callees).toContain("symbol:pkg/core/helpers.py:normalize_key:resolved");
    expect(callees).toContain("symbol:pkg/core/base.py:BaseValidator.check:resolved");

    // Docstring extracted cleanly into CAS outline
    const outline = engine.outline({ targets: ["pkg/model.py"] });
    expect(outline.entries[0].outline).toContain("Validates individual fields.");
  });

  it("parses .tsx JSX cleanly and resolves tsconfig path aliases + extends/implements", () => {
    mkdirSync(join(root, "src", "ui"), { recursive: true });
    mkdirSync(join(root, "src", "core"), { recursive: true });
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@/*": ["src/*"] },
        },
      }),
    );
    writeFileSync(
      join(root, "src", "core", "service.ts"),
      [
        "export interface Runner {",
        "  execute(): void;",
        "}",
        "export class BaseService {",
        "  boot(): void {}",
        "}",
        "export class AppService extends BaseService implements Runner {",
        "  execute(): void {",
        "    this.boot();",
        "  }",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "ui", "Widget.tsx"),
      [
        'import { AppService } from "@/core/service";',
        "",
        "export function Widget() {",
        "  const svc = new AppService();",
        "  svc.execute();",
        "  return <div className='card'><span>Hello</span></div>;",
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    const widgetSyms = engine.store.getSymbols({ path: "src/ui/Widget.tsx" });
    expect(widgetSyms.map((s) => s.name)).toContain("Widget");

    // tsconfig `@/*` alias resolved!
    const imports = engine.store.getEdges({ fromPath: "src/ui/Widget.tsx", types: ["imports"] });
    expect(imports.map((e) => e.toPath)).toEqual(["src/core/service.ts"]);

    // Both `extends BaseService` and `implements Runner` emitted!
    const exts = engine.store.getEdges({ fromId: "symbol:src/core/service.ts:AppService", types: ["extends"] });
    expect(exts.map((e) => e.toId).sort()).toEqual([
      "symbol:src/core/service.ts:BaseService",
      "symbol:src/core/service.ts:Runner",
    ]);

    // `this.boot()` walked extends to BaseService.boot!
    const calls = engine.store.getEdges({ fromId: "symbol:src/core/service.ts:AppService.execute", types: ["calls"] });
    expect(calls.map((c) => c.toId)).toContain("symbol:src/core/service.ts:BaseService.boot");
  });

  it("extracts Go structs, receiver methods, and Rust trait impls + crate imports", () => {
    mkdirSync(join(root, "go_pkg"), { recursive: true });
    writeFileSync(
      join(root, "go_pkg", "server.go"),
      [
        "package server",
        "type Base struct {}",
        "type Server struct {",
        "  Base",
        "}",
        "func (s *Server) Start() error {",
        "  return nil",
        "}",
      ].join("\n"),
    );

    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "store.rs"),
      [
        "pub trait Engine {",
        "  fn run(&self);",
        "}",
        "pub struct MemEngine;",
        "impl Engine for MemEngine {",
        "  fn run(&self) {}",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "lib.rs"),
      [
        "mod store;",
        "use crate::store::MemEngine;",
        "pub fn init() {",
        "  let _e = MemEngine;",
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();

    expect(engine.store.getSymbols({ path: "go_pkg/server.go" }).map((s) => s.name)).toEqual([
      "Base",
      "Server",
      "Server.Start",
    ]);
    expect(
      engine.store.getEdges({ fromId: "symbol:go_pkg/server.go:Server", types: ["extends"] }).map((e) => e.toId),
    ).toEqual(["symbol:go_pkg/server.go:Base"]);

    expect(engine.store.getSymbols({ path: "src/store.rs" }).map((s) => s.name)).toEqual([
      "Engine",
      "Engine.run",
      "MemEngine",
      "MemEngine.run",
    ]);
    expect(
      engine.store.getEdges({ fromId: "symbol:src/store.rs:MemEngine", types: ["extends"] }).map((e) => e.toId),
    ).toEqual(["symbol:src/store.rs:Engine"]);
    expect(
      engine.store.getEdges({ fromPath: "src/lib.rs", types: ["imports"] }).map((e) => e.toPath),
    ).toEqual(["src/store.rs"]);
  });
});
