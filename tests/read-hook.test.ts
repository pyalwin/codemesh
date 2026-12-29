import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodeMeshEngine } from "../src/engine/index.js";
import { handleReadHook } from "../src/harness/read-hook.js";

const dirs: string[] = [];

function makeSampleFile(extraHeaderLines = 0, bodyReturn = "1"): string {
  const header = Array.from({ length: extraHeaderLines }, (_, i) => `// shift ${i + 1}`).join("\n");
  const padding = Array.from({ length: 30 }, (_, i) => `export const CONST_${i} = ${i};`).join("\n");
  return `${header ? header + "\n" : ""}${padding}

export function computeTarget(x: number): number {
  const step = x + 1;
  return step + ${bodyReturn};
}

export function untouchedHelper(y: number): number {
  return y * 2;
}
`;
}

function makeRepo(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "codemesh-hook-test-"));
  dirs.push(dir);
  writeFileSync(join(dir, "app.ts"), content, "utf-8");
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("MVCC Read-Ledger Harness Hook (Claude Code & Antigravity)", () => {
  it("Claude Code: passes first Read, intercepts unchanged repeat, allows retry valve, and clears on PreCompact", () => {
    const root = makeRepo(makeSampleFile(0, "1"));
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const absPath = join(root, "app.ts");
    const basePre = {
      hook_event_name: "PreToolUse",
      session_id: "sess-claude-1",
      cwd: root,
      tool_name: "Read",
      tool_input: { file_path: absPath },
    };

    // 1. First read passes through cleanly
    expect(handleReadHook(engine, basePre)).toEqual({});

    // PostToolUse records the read span in read_ledger
    expect(
      handleReadHook(engine, {
        hook_event_name: "PostToolUse",
        session_id: "sess-claude-1",
        cwd: root,
        tool_name: "Read",
        tool_input: { file_path: absPath },
        tool_response: { file: { filePath: absPath, startLine: 1, numLines: 40, totalLines: 40 } },
      }),
    ).toEqual({});

    // 2. Unchanged repeat read is intercepted with UNCHANGED notice
    const repeat = handleReadHook(engine, basePre) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(repeat.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(repeat.hookSpecificOutput?.permissionDecisionReason).toContain("UNCHANGED");

    // 3. Immediate explicit retry passes through (retry safety valve)
    expect(handleReadHook(engine, basePre)).toEqual({});

    // 4. PreCompact clears the ledger so post-compaction read passes through
    handleReadHook(engine, { hook_event_name: "PreCompact", session_id: "sess-claude-1", cwd: root });
    expect(engine.getReadLedger("sess-claude-1")).toEqual([]);
    expect(handleReadHook(engine, basePre)).toEqual({});

    engine.close();
  });

  it("Claude Code: post-edit re-read delivers compact MVCC delta with inline changed symbol body", () => {
    const root = makeRepo(makeSampleFile(0, "1"));
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const absPath = join(root, "app.ts");
    // Record initial full read at tx:1
    handleReadHook(engine, {
      hook_event_name: "PostToolUse",
      session_id: "sess-claude-2",
      cwd: root,
      tool_name: "Read",
      tool_input: { file_path: absPath },
      tool_response: { file: { filePath: absPath, startLine: 1, numLines: 40, totalLines: 40 } },
    });

    // Shift lines by +10 and edit ONLY computeTarget body
    writeFileSync(absPath, makeSampleFile(10, "999"), "utf-8");

    const postEdit = handleReadHook(engine, {
      hook_event_name: "PreToolUse",
      session_id: "sess-claude-2",
      cwd: root,
      tool_name: "Read",
      tool_input: { file_path: absPath },
    }) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

    expect(postEdit.hookSpecificOutput?.permissionDecision).toBe("deny");
    const msg = postEdit.hookSpecificOutput?.permissionDecisionReason ?? "";
    expect(msg).toContain("DELTA for app.ts");
    expect(msg).toContain("computeTarget");
    expect(msg).toContain("return step + 999;");
    expect(msg).toContain("MOVED");
    engine.close();
  });

  it("Antigravity (agy): uses PostToolUse overwriteResult for unchanged repeat and post-edit MVCC delta", () => {
    const root = makeRepo(makeSampleFile(0, "1"));
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    const absPath = join(root, "app.ts");
    const agyPost = {
      hookEventName: "PostToolUse",
      conversationId: "conv-agy-1",
      cwd: root,
      toolCall: { id: "t1", name: "read_file", args: { Path: absPath } },
      result: "(full file text)",
    };

    // 1. First read passes through and records in ledger
    expect(handleReadHook(engine, agyPost)).toEqual({});

    // 2. Unchanged repeat read replaces bulky output via overwriteResult
    const repeat = handleReadHook(engine, agyPost) as { overwriteResult?: string };
    expect(repeat.overwriteResult).toContain("UNCHANGED");

    // 3. Edit shifts lines + modifies computeTarget -> overwriteResult delivers exact delta
    writeFileSync(absPath, makeSampleFile(8, "42"), "utf-8");
    const delta = handleReadHook(engine, agyPost) as { overwriteResult?: string };
    expect(delta.overwriteResult).toContain("DELTA for app.ts");
    expect(delta.overwriteResult).toContain("return step + 42;");

    // 4. Subsequent read at the new tx is now UNCHANGED!
    const repeatAfter = handleReadHook(engine, agyPost) as { overwriteResult?: string };
    expect(repeatAfter.overwriteResult).toContain("UNCHANGED");
    engine.close();
  });

  it("fails open on tiny reads (< minLines) and non-indexed files", () => {
    const root = makeRepo(makeSampleFile(0, "1"));
    writeFileSync(join(root, "notes.txt"), "hello world\n".repeat(50), "utf-8");
    const engine = new CodeMeshEngine({ projectRoot: root, dbPath: ":memory:" });
    engine.sync();

    // Non-indexed file -> {}
    expect(
      handleReadHook(engine, {
        hookEventName: "PostToolUse",
        conversationId: "c1",
        cwd: root,
        toolCall: { name: "read_file", args: { Path: join(root, "notes.txt") } },
      }),
    ).toEqual({});

    // Tiny read (< 25 lines) -> {} even on repeat
    const tiny = {
      hookEventName: "PostToolUse",
      conversationId: "c1",
      cwd: root,
      toolCall: { name: "read_file", args: { Path: join(root, "app.ts"), StartLine: 1, EndLine: 5 } },
    };
    expect(handleReadHook(engine, tiny)).toEqual({});
    expect(handleReadHook(engine, tiny)).toEqual({});
    engine.close();
  });
});
