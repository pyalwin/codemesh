import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, symlinkSync } from "node:fs";
import { Loop } from "./loop.mjs";
import { openai, parseDecision } from "./provider.mjs";
import { options } from "./run.mjs";
const action = (action, target = "", text = "", old = "") => ({ action, target, text, old });
const usage = { input: 400, cached: 200, uncached: 200, output: 30, reasoning: 10 };
function setup(t, arm) {
  const dir = mkdtempSync(join(tmpdir(), "code-loop-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const root = join(dir, "repo");
  mkdirSync(root);
  writeFileSync(join(root, "a.py"), "def demo(): return 1\n");
  writeFileSync(join(root, "run.log"), "ARCHIVE_ME\n1 passed in 0.2s\n");
  const opt = options(["--arms", arm, "--turns", "8", "--interval", "5", "--task", "unused", "--out", dir]);
  return new Loop(root, dir, "repair demo", { ...opt, arm });
}

for (const arm of "ABCDE")
  test("explicit agent policy " + arm, async (t) => {
    const loop = setup(t, arm);
    const saved = [];
    const plan = [
      action("read", "a.py:1"),
      action("shell", "", "cat run.log"),
      action("edit", "a.py", "return 2", "return 1"),
      action("read", "a.py:1"),
      action("read", "a.py:1"),
      ...("CDE".includes(arm) ? [action("obs_get", "obs-0001", "ARCHIVE_ME")] : []),
      action("finish", "", "done"),
    ];
    const report = await loop.run((req) => {
      saved.push(req);
      return { action: plan.shift(), usage };
    });
    assert.equal(report.input, saved.length * 400);
    assert.equal(report.finished, true);
    assert.equal(readFileSync(join(loop.root, "a.py"), "utf8"), "def demo(): return 2\n");
    assert.equal(saved[0].actions.includes("graph"), "BCD".includes(arm));
    assert.equal(saved[2].current.includes("1: ARCHIVE_ME"), false);
    assert.equal(saved[2].current.includes("1 passed in 0.2s"), "AB".includes(arm));
    if ("CDE".includes(arm)) assert.match(saved.at(-1).current, /1: ARCHIVE_ME/);
    if ("DE".includes(arm)) {
      assert.equal(saved[0].prefix, saved[4].prefix);
      assert.notEqual(saved[0].prefix, saved[5].prefix);
      assert.match(saved[3].current, /def demo\(\): return 2/);
      assert.match(saved[3].current, /Latest edit/);
      assert.doesNotMatch(saved[5].current, /def demo\(\): return 1/);
      if (arm === "E") assert.equal(saved[4].stats.l1Bytes, saved[0].stats.l1Bytes);
    }
  });
test("path escape and symlinks rejected, shell writes disposable", (t) => {
  const l = setup(t, "A");
  assert.throws(() => l.act(action("edit", "../x", "bad")));
  symlinkSync("/tmp", join(l.root, "sym"));
  assert.throws(() => l.act(action("edit", "sym/x", "bad")));
  assert.match(
    l.act(action("shell", "", 'echo bad >a.py; test ! -e /workspace; test -z "$OPENAI_API_KEY"')),
    /exit 0/,
  );
  assert.match(l.act(action("read", "a.py")), /return 1/);
});
test("Responses API has a stable first message, no linked history, and separate cached usage", async () => {
  const prior = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fake";
  try {
    const result = await openai(
      { instructions: "rules", actions: ["finish"], prefix: "anchor", current: "latest" },
      { model: "test", effort: "high", timeout: 3000 },
      async (url, req) => {
        const b = JSON.parse(req.body);
        assert.deepEqual(
          b.input.map((m) => m.content),
          ["anchor", "latest"],
        );
        assert.equal(b.previous_response_id, undefined);
        assert.equal(b.store, false);
        return {
          ok: true,
          json: async () => ({
            status: "completed",
            output: [{ content: [{ type: "output_text", text: JSON.stringify(action("finish")) }] }],
            usage: {
              input_tokens: 400,
              input_tokens_details: { cached_tokens: 200 },
              output_tokens: 30,
              output_tokens_details: { reasoning_tokens: 10 },
            },
          }),
        };
      },
    );
    assert.deepEqual(result.usage, usage);
  } finally {
    if (prior === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prior;
  }
});

test("Codex executes only designated final output and rejects native actions", () => {
  const last = JSON.stringify(action("finish", "", "verified"));
  const events = [
    { type: "turn.started" },
    {
      type: "item.completed",
      item: { type: "agent_message", text: JSON.stringify(action("shell", "", "discarded")) },
    },
    { type: "item.completed", item: { type: "agent_message", text: last } },
    {
      type: "turn.completed",
      usage: { input_tokens: 400, cached_input_tokens: 200, output_tokens: 30, reasoning_output_tokens: 10 },
    },
  ];
  const parse = (final = last) =>
    parseDecision(
      { stdout: events.map((x) => JSON.stringify(x)).join("\n"), status: 0 },
      ["finish", "shell"],
      () => final,
    );
  assert.equal(parse().action.action, "finish");
  assert.equal(parse().commentary, 1);
  assert.throws(() => parse("other"), /does not match/);
  events.splice(1, 0, { type: "item.started", item: { type: "command_execution" } });
  assert.throws(() => parse(), /native tool/);
});
test("40 decisions keep raw logs archived, checkpoints stable, and tool history bounded", async (t) => {
  const loop = setup(t, "E");
  loop.opt.turns = 40;
  const snapshots = [];
  const report = await loop.run((req) => {
    snapshots.push(req);
    return {
      action: snapshots.length === 40 ? action("finish", "", "ok") : action("shell", "", "cat run.log"),
      usage,
    };
  });
  assert.equal(report.turns, 40);
  assert.equal(new Set(snapshots.map((x) => x.prefix)).size, 8);
  assert.ok(snapshots.every((x) => !x.current.includes("ARCHIVE_ME")));
  assert.equal(snapshots.at(-1).current.match(/"action":"shell"/g).length, 2);
  assert.ok(snapshots.at(-1).current.includes("obs-0039"));
});
