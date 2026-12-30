// One stateless decision per request. The caller owns the history.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function schema(actions) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["action", "target", "old", "text"],
    properties: {
      action: { type: "string", enum: actions },
      target: { type: "string" },
      old: { type: "string" },
      text: { type: "string" },
    },
  };
}

export function usage(u) {
  const input = u.input_tokens,
    output = u.output_tokens;
  const cached = u.input_tokens_details?.cached_tokens ?? u.cached_input_tokens ?? null;
  const reasoning = u.output_tokens_details?.reasoning_tokens ?? u.reasoning_output_tokens ?? null;
  if (![input, output].every(Number.isSafeInteger) || cached > input) throw Error("Invalid token counts");
  return { input, cached, uncached: cached === null ? null : input - cached, output, reasoning };
}

export async function openai(req, opt, send = fetch) {
  if (!process.env.OPENAI_API_KEY) throw Error("Set OPENAI_API_KEY for the Responses API");
  const body = {
    model: opt.model,
    store: false,
    reasoning: { effort: opt.effort },
    instructions: req.instructions,
    input: [
      { role: "user", content: req.prefix },
      { role: "user", content: req.current },
    ],
    text: { format: { type: "json_schema", name: "action", strict: true, schema: schema(req.actions) } },
  };
  // No previous_response_id. OpenAI does automatic prefix caching.
  const response = await send("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opt.timeout),
  });
  if (!response.ok) throw Error("Responses HTTP " + response.status);
  const result = await response.json();
  if (result.status !== "completed") throw Error("Incomplete response " + result.status);
  const msg = result.output.flatMap((o) => o.content ?? []).find((o) => o.type === "output_text");
  return { action: JSON.parse(msg.text), usage: usage(result.usage) };
}

export function codex(req, opt) {
  const dir = mkdtempSync(join(tmpdir(), "codemesh-decision-"));
  try {
    const path = join(dir, "action.json"),
      final = join(dir, "final.json");
    writeFileSync(path, JSON.stringify(schema(req.actions)));
    const instructions = join(dir, "instructions.txt");
    writeFileSync(instructions, req.instructions);
    const args = [
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--json",
      "--model",
      opt.model,
      "--output-schema",
      path,
      "--output-last-message",
      final,
    ];
    const settings = [
      'approval_policy="never"',
      'web_search="disabled"',
      "mcp_servers={}",
      "orchestrator.mcp.enabled=false",
      "skills.include_instructions=false",
      "orchestrator.skills.enabled=false",
      "include_environment_context=false",
      "model_instructions_file=" + JSON.stringify(instructions),
      "model_reasoning_effort=" + JSON.stringify(opt.effort),
    ];
    for (const feature of [
      "shell_tool",
      "unified_exec",
      "shell_snapshot",
      "code_mode",
      "code_mode_only",
      "code_mode_host",
      "apps",
      "plugins",
      "hooks",
      "multi_agent",
      "browser_use",
      "image_generation",
      "memories",
      "skill_search",
    ])
      settings.push("features." + feature + "=false");
    for (const s of settings) args.push("-c", s);
    const r = spawnSync("codex", [...args, "-"], {
      cwd: dir,
      input: req.prefix + "\n\n" + req.current,
      encoding: "utf8",
      timeout: opt.timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (r.error) throw r.error;
    return parseDecision(r, req.actions, () => readFileSync(final, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function parseDecision(r, actions, finalText) {
  const events = r.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const errors = events.filter((e) => e.type === "error" || e.type === "turn.failed");
  if (r.status !== 0 || errors.length)
    throw Error(
      "Codex failed: " + (errors.at(-1)?.error?.message ?? errors.at(-1)?.message ?? r.stderr).slice(-360),
    );
  const completed = events.filter((e) => e.type === "item.completed").map((e) => e.item);
  const started = events.findIndex((e) => e.type === "turn.started");
  const bad = events.find(
    (e, i) =>
      e.item &&
      !["agent_message", "reasoning"].includes(e.item.type) &&
      !(
        i < started &&
        e.item.type === "error" &&
        e.item.message?.startsWith("Code Mode is unavailable because code-mode host is disabled.")
      ),
  );
  if (bad || started < 0) throw Error("Unexpected native tool or error: " + bad?.item?.type);
  const replies = completed.filter((i) => i.type === "agent_message");
  const turns = events.filter((e) => e.type === "turn.completed");
  // Codex may emit commentary that itself resembles an action. Only the
  // designated final output is executable, even when the reasoning model
  // emitted multiple structured candidate messages.
  if (turns.length !== 1 || !replies.length) throw Error("Expected one completed decision");
  const raw = finalText().trim();
  if (raw !== replies.at(-1).text.trim()) throw Error("Final output does not match last agent message");
  const action = JSON.parse(raw);
  if (!actions.includes(action.action)) throw Error("Unknown provider action");
  return { action, usage: usage(turns[0].usage), commentary: replies.length - 1 };
}
