import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";
import { formatAtlas, formatGraph, formatLocate, formatOutline, formatTxDiff } from "../src/format/compact-text.js";
import { createServer } from "../src/server.js";

describe("6 Orthogonal Primitives, Span-Projected Body Search, Formatting & MCP", () => {
  let root: string;
  let engine: CodeMeshEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemesh-prim-"));
    mkdirSync(join(root, "core"), { recursive: true });
    mkdirSync(join(root, "api"), { recursive: true });

    writeFileSync(
      join(root, "core", "billing.ts"),
      [
        "export class BillingEngine {",
        "  /** Validates invoice currency and throws on unsupported code. */",
        "  validateCurrency(code: string): boolean {",
        '    if (code === "XXX") {',
        '      throw new Error("UNSUPPORTED_CURRENCY_CODE");',
        "    }",
        "    return code.length === 3;",
        "  }",
        "",
        "  charge(amount: number, code: string): number {",
        "    this.validateCurrency(code);",
        "    return amount * 100;",
        "  }",
        "}",
      ].join("\n"),
    );

    writeFileSync(
      join(root, "api", "checkout.ts"),
      [
        'import { BillingEngine } from "../core/billing.js";',
        "",
        "export function handleCheckout(amount: number): number {",
        "  const b = new BillingEngine();",
        '  return b.charge(amount, "USD");',
        "}",
      ].join("\n"),
    );

    engine = new CodeMeshEngine({ projectRoot: root });
    engine.sync();
  });

  afterEach(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("returns byte-identical deterministic atlas across repeated calls", () => {
    const a1 = formatAtlas(engine.atlas());
    const a2 = formatAtlas(engine.atlas());
    expect(a1).toBe(a2);
    expect(a1).toContain("[tx:1] atlas .");
    expect(a1).toContain("api -> core (1)");
    expect(a1).toContain("BillingEngine:L1-14");
  });

  it("locates literal error strings inside function bodies and projects them onto the enclosing symbol", () => {
    const res = engine.locate({ query: "UNSUPPORTED_CURRENCY_CODE" });
    expect(res.references.length).toBe(1);
    expect(res.references[0].path).toBe("core/billing.ts");
    expect(res.references[0].line).toBe(5);
    expect(res.references[0].enclosingSymbol?.name).toBe("BillingEngine.validateCurrency");
    expect(res.references[0].enclosingSymbol?.lineStart).toBe(3);
    expect(res.references[0].enclosingSymbol?.lineEnd).toBe(8);

    const rendered = formatLocate(res);
    expect(rendered).toContain("in method BillingEngine.validateCurrency [L3-8]");
  });

  it("supports outline with MVCC unchanged short-circuit and class-scoped outlines", () => {
    const fullOutline = engine.outline({ targets: ["core/billing.ts"] });
    expect(fullOutline.entries[0].status).toBe("ok");
    expect(fullOutline.entries[0].outline).toContain("L3-8  method validateCurrency");

    // Passing sinceTx=1 short-circuits because file_hash hasn't changed!
    const shortCircuited = engine.outline({ targets: ["core/billing.ts"], sinceTx: 1 });
    expect(shortCircuited.entries[0].status).toBe("unchanged");
    expect(formatOutline(shortCircuited)).toContain("[UNCHANGED — skip re-read]");

    // Class-scoped outline
    const clsOnly = engine.outline({ targets: ["core/billing.ts:BillingEngine"] });
    expect(clsOnly.entries[0].outline).toContain("validateCurrency");
    expect(clsOnly.entries[0].outline).toContain("charge");
  });

  it("enforces strict maxBytes budget on compact text renderers", () => {
    const bigAtlas = formatAtlas(engine.atlas(), 512);
    expect(Buffer.byteLength(bigAtlas, "utf-8")).toBeLessThanOrEqual(512);

    const bigGraph = formatGraph(engine.graph({ target: "core/billing.ts:BillingEngine.charge" }), 512);
    expect(Buffer.byteLength(bigGraph, "utf-8")).toBeLessThanOrEqual(512);

    const diffText = formatTxDiff(engine.txDiff({ sinceTx: 1 }), 512);
    expect(Buffer.byteLength(diffText, "utf-8")).toBeLessThanOrEqual(512);
  });

  it("registers the 7 lean orthogonal tools on the MCP server", () => {
    const server = createServer(engine);
    // Access internal tool registry of McpServer to assert exact 7-tool surface
    const registered = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
    expect(Object.keys(registered).sort()).toEqual([
      "codemesh_atlas",
      "codemesh_graph",
      "codemesh_investigate",
      "codemesh_locate",
      "codemesh_memory",
      "codemesh_outline",
      "codemesh_tx",
    ]);
  });
});
