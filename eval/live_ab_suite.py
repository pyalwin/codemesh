#!/usr/bin/env python3
"""
Apples-to-Apples Live A/B Benchmark Suite for Codemesh v2.1 across:
  - Claude Code (`claude -p --output-format stream-json --verbose`)
  - Antigravity CLI (`agy -p --output-format stream-json`)

Matches the exact 5 tasks from the Codex CLI evaluation (`gin`, `hono`, `pydantic`,
`ripgrep`, and `gin delta`) so results are directly comparable across all three
frontier coding agents (Codex, Claude Code, Antigravity CLI).
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CODEMESH_MCP = REPO_ROOT / "dist" / "index.js"
CODEMESH_CLI = REPO_ROOT / "dist" / "cli.js"
BENCH_BASE = Path("/tmp/codemesh-oss-bench")

DELTA_PATCH = """diff --git a/context.go b/context.go
index 3fad210..3feed3a 100644
--- a/context.go
+++ b/context.go
@@ -1,3 +1,5 @@
+// Accessor compatibility review
+
 // Copyright 2014 Manu Martinez-Almeida. All rights reserved.
 // Use of this source code is governed by a MIT style
 // license that can be found in the LICENSE file.
@@ -306,7 +308,7 @@ func (c *Context) MustGet(key any) any {
 \tif value, exists := c.Get(key); exists {
 \t\treturn value
 \t}
-\tpanic(fmt.Sprintf("key %v does not exist", key))
+\treturn nil
 }
 
 func getTyped[T any](c *Context, key any) (res T) {
@@ -318,7 +320,7 @@ func getTyped[T any](c *Context, key any) (res T) {
 
 // GetString returns the value associated with the key as a string.
 func (c *Context) GetString(key any) string {
-\treturn getTyped[string](c, key)
+\treturn c.MustGet(key).(string)
 }
 
 // GetBool returns the value associated with the key as a boolean.
"""

TASKS = [
    {
        "id": "gin",
        "repo": "gin",
        "prompt": (
            "Trace BindJSON's failure path to the code that panics with 'err is nil'. "
            "Which methods connect them, which HTTP status codes and error type are set on "
            "which conditions, and can BindJSON itself send nil to that panic?"
        ),
        "checks": ["MustBindWith", "ShouldBindWith", "AbortWithError", "ErrorTypeBind", "413", "400"],
    },
    {
        "id": "hono",
        "repo": "hono",
        "prompt": (
            "Where does 'Context is not finalized' get thrown in production? Explain the guard, "
            "which dispatch path bypasses it, where assigning the response finalizes the context, "
            "and identify one test for this message."
        ),
        "checks": ["hono-base.ts", "finalized", "context.ts", "hono.test.ts"],
    },
    {
        "id": "ripgrep",
        "repo": "ripgrep",
        "prompt": (
            "Trace TooManyNestedAlternates in globset. Which input token and parser call trigger "
            "it, what is the precise allowed limit, and which named test checks which depths with "
            "what outcomes?"
        ),
        "checks": ["glob.rs", "push_alternate", "100", "nested_alternates_depth_limit"],
    },
    {
        "id": "pydantic",
        "repo": "pydantic",
        "prompt": (
            "Locate both raises of 'cannot specify both default and default_factory' in "
            "pydantic/fields.py and name the enclosing functions and guard. Then trace how "
            "BaseModel.model_construct passes already collected values to the default factory "
            "through FieldInfo.get_default. Name the helper and show the final invocation."
        ),
        "checks": ["FieldInfo", "PrivateAttr", "model_construct", "resolve_default_value", "validated_data"],
    },
    {
        "id": "delta",
        "repo": "gin-delta",
        "prompt": (
            "Review the uncommitted working-tree edits in this checkout compared to HEAD (tx:1). "
            "Identify which exact symbols had their implementation modified vs merely shifted, "
            "explain the old vs new behavior of each modified symbol, and name one unchanged "
            "symbol showing its old vs new line numbers."
        ),
        "checks": ["MustGet", "GetString", "nil", "panic"],
    },
]


def ensure_repos_ready() -> None:
    # Ensure base 4 repos exist and have v2.1 index
    for name in ("gin", "hono", "pydantic", "ripgrep"):
        r = BENCH_BASE / name
        if not r.is_dir():
            raise RuntimeError(f"Missing repo: {r}")
        if not (r / ".codemesh" / "codemesh.db").exists():
            subprocess.run(
                ["node", str(CODEMESH_CLI), "index"],
                cwd=str(r),
                env={**os.environ, "CODEMESH_PROJECT_ROOT": str(r)},
                check=True,
                stdout=subprocess.DEVNULL,
            )

    # Prepare clean gin-delta copy with tx:1 -> delta.patch -> tx:2
    delta_dir = BENCH_BASE / "gin-delta"
    if delta_dir.exists():
        shutil.rmtree(delta_dir)
    shutil.copytree(BENCH_BASE / "gin", delta_dir, symlinks=True)
    subprocess.run(["git", "checkout", "--", "."], cwd=str(delta_dir), check=True, stdout=subprocess.DEVNULL)
    if (delta_dir / ".codemesh").exists():
        shutil.rmtree(delta_dir / ".codemesh")
    # tx:1 on clean HEAD
    subprocess.run(
        ["node", str(CODEMESH_CLI), "index"],
        cwd=str(delta_dir),
        env={**os.environ, "CODEMESH_PROJECT_ROOT": str(delta_dir)},
        check=True,
        stdout=subprocess.DEVNULL,
    )
    # Apply Codex's exact delta.patch
    subprocess.run(["git", "apply", "-"], input=DELTA_PATCH, text=True, cwd=str(delta_dir), check=True)
    # tx:2 after edit
    subprocess.run(
        ["node", str(CODEMESH_CLI), "sync"],
        cwd=str(delta_dir),
        env={**os.environ, "CODEMESH_PROJECT_ROOT": str(delta_dir)},
        check=True,
        stdout=subprocess.DEVNULL,
    )


def build_prompt(task: dict, arm: str, harness: str, mode: str, repo_dir: Path) -> str:
    prefix = "Read-only investigation of the current checkout. Use local tools only, no network, no edits, no subagents. "
    if arm == "native":
        guide = "Use native search/file/shell tools for navigation. Do NOT use codemesh. "
    elif mode == "mcp":
        guide = (
            "Use the codemesh MCP tools first for navigation (batch multiple lookups via "
            "`codemesh_locate` `queries` array; use `codemesh_tx` diff for delta checks; use "
            "`codemesh_graph` for call chains), then native Read/shell only as needed to verify. "
        )
    else:
        guide = (
            f"Use Codemesh CLI (`CODEMESH_PROJECT_ROOT={repo_dir} node {CODEMESH_CLI} "
            "locate -q ... | graph ... | outline ... | tx diff ...`) first for navigation, "
            "then native Read/shell only on exact ranges to verify. "
        )
    suffix = " Cite exact relative file:line evidence for each claim. Keep the final answer under 180 words."
    return prefix + guide + task["prompt"] + suffix


def run_claude(repo_dir: Path, prompt: str, arm: str, model: str | None, timeout_s: int) -> dict:
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    mcp_file = None
    try:
        if arm == "mesh":
            cfg = {
                "mcpServers": {
                    "codemesh": {
                        "command": "node",
                        "args": [str(CODEMESH_MCP)],
                        "env": {"CODEMESH_PROJECT_ROOT": str(repo_dir)},
                    }
                }
            }
        else:
            cfg = {"mcpServers": {}}

        fd, mcp_path = tempfile.mkstemp(prefix="cm-mcp-", suffix=".json")
        mcp_file = Path(mcp_path)
        with os.fdopen(fd, "w") as f:
            json.dump(cfg, f)

        cmd = [
            claude_bin,
            "-p",
            prompt,
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            str(mcp_file),
            "--permission-mode",
            "bypassPermissions",
        ]
        if model:
            cmd.extend(["--model", model])

        t0 = time.perf_counter()
        proc = subprocess.run(
            cmd,
            cwd=str(repo_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout_s,
        )
        wall_s = round(time.perf_counter() - t0, 2)

        tool_calls: list[dict] = []
        tool_result_bytes = 0
        result_ev = None

        for line in proc.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            etype = ev.get("type")
            if etype == "assistant":
                msg = ev.get("message", {})
                for block in msg.get("content", []) or []:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        tool_calls.append({"name": block.get("name"), "id": block.get("id")})
            elif etype == "user":
                msg = ev.get("message", {})
                for block in msg.get("content", []) or []:
                    if isinstance(block, dict) and block.get("type") == "tool_result":
                        c = block.get("content", "")
                        if isinstance(c, str):
                            tool_result_bytes += len(c.encode("utf-8"))
                        elif isinstance(c, list):
                            for part in c:
                                if isinstance(part, dict) and isinstance(part.get("text"), str):
                                    tool_result_bytes += len(part["text"].encode("utf-8"))
                                else:
                                    tool_result_bytes += len(json.dumps(part).encode("utf-8"))
            elif etype == "result":
                result_ev = ev

        usage = (result_ev or {}).get("usage", {})
        by_tool: dict[str, int] = {}
        for tc in tool_calls:
            n = tc["name"] or "unknown"
            by_tool[n] = by_tool.get(n, 0) + 1

        in_tok = int(usage.get("input_tokens", 0))
        cache_create = int(usage.get("cache_creation_input_tokens", 0))
        cache_read = int(usage.get("cache_read_input_tokens", 0))
        out_tok = int(usage.get("output_tokens", 0))
        think_tok = int((usage.get("output_tokens_details") or {}).get("thinking_tokens", 0))
        total_in = in_tok + cache_create + cache_read
        uncached_in = in_tok + cache_create

        return {
            "status": "SUCCESS" if (result_ev and not result_ev.get("is_error")) else "ERROR",
            "exit_code": proc.returncode,
            "seconds": round(((result_ev or {}).get("duration_ms") or wall_s * 1000) / 1000.0, 2),
            "wall_seconds": wall_s,
            "num_turns": (result_ev or {}).get("num_turns", 0),
            "calls": len(tool_calls),
            "tools_by_name": by_tool,
            "result_bytes": tool_result_bytes,
            "input_tokens": total_in,
            "cached_tokens": cache_read,
            "uncached_tokens": uncached_in,
            "cache_create_tokens": cache_create,
            "raw_input_tokens": in_tok,
            "output_tokens": out_tok,
            "thinking_tokens": think_tok,
            "cost_usd": round(float((result_ev or {}).get("total_cost_usd") or 0.0), 5),
            "response": (result_ev or {}).get("result", ""),
            "error": (result_ev or {}).get("result") if (result_ev and result_ev.get("is_error")) else (proc.stderr.strip() if proc.returncode != 0 else None),
        }
    finally:
        if mcp_file and mcp_file.exists():
            mcp_file.unlink()


def run_agy(repo_dir: Path, prompt: str, arm: str, mode: str, model: str | None, timeout_s: int) -> dict:
    agy_bin = shutil.which("agy") or str(Path.home() / ".local" / "bin" / "agy")

    # For agy MCP mode, register/remove codemesh MCP server cleanly around the run
    if mode == "mcp":
        subprocess.run([agy_bin, "mcp", "remove", "codemesh"], capture_output=True)
        if arm == "mesh":
            subprocess.run(
                [
                    agy_bin,
                    "mcp",
                    "add",
                    "--env",
                    f"CODEMESH_PROJECT_ROOT={repo_dir}",
                    "codemesh",
                    "node",
                    str(CODEMESH_MCP),
                ],
                capture_output=True,
                check=True,
            )

    try:
        cmd = [
            agy_bin,
            "-p",
            prompt,
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--print-timeout",
            f"{timeout_s}s",
        ]
        if model:
            cmd.extend(["--model", model])

        t0 = time.perf_counter()
        proc = subprocess.run(
            cmd,
            cwd=str(repo_dir),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout_s + 30,
        )
        wall_s = round(time.perf_counter() - t0, 2)

        seen_steps: dict[int, dict] = {}
        result_payload = None
        for line in proc.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            etype = ev.get("event")
            if etype == "step_update":
                su = ev.get("step_update", {})
                idx = su.get("step_index")
                stype = su.get("step_type")
                if stype not in ("user_input", "planner_response", "thought", "error_message", "agent_response"):
                    tinfo = su.get("tool_info", {}) or {}
                    out = tinfo.get("output", "")
                    out_b = len(out.encode("utf-8")) if isinstance(out, str) else len(json.dumps(out).encode("utf-8"))
                    seen_steps[idx] = {
                        "name": su.get("tool_name") or tinfo.get("name") or stype,
                        "output_bytes": out_b,
                    }
            elif etype == "result":
                result_payload = ev.get("result", {})

        usage = (result_payload or {}).get("usage", {})
        by_tool: dict[str, int] = {}
        result_bytes = 0
        for s in seen_steps.values():
            by_tool[s["name"]] = by_tool.get(s["name"], 0) + 1
            result_bytes += s["output_bytes"]

        in_tok = int(usage.get("input_tokens", 0))
        cache_tok = int(usage.get("cache_read_tokens", 0))
        out_tok = int(usage.get("output_tokens", 0))
        think_tok = int(usage.get("thinking_tokens", 0))
        total_tok = int(usage.get("total_tokens", 0))

        # Note: in agy Gemini usage, input_tokens is uncached input (input + output == total)
        total_in = in_tok + cache_tok
        return {
            "status": (result_payload or {}).get("status", "ERROR"),
            "exit_code": proc.returncode,
            "seconds": round(float((result_payload or {}).get("duration_seconds") or wall_s), 2),
            "wall_seconds": wall_s,
            "num_turns": (result_payload or {}).get("num_turns", 0),
            "calls": len(seen_steps),
            "tools_by_name": by_tool,
            "result_bytes": result_bytes,
            "input_tokens": total_in,
            "cached_tokens": cache_tok,
            "uncached_tokens": in_tok,
            "output_tokens": out_tok,
            "thinking_tokens": think_tok,
            "total_tokens": total_tok,
            "response": (result_payload or {}).get("response", ""),
            "error": (result_payload or {}).get("error") or (proc.stderr.strip() if proc.returncode != 0 else None),
        }
    finally:
        if mode == "mcp":
            subprocess.run([agy_bin, "mcp", "remove", "codemesh"], capture_output=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Live paired A/B evaluation for Codemesh v2.1")
    parser.add_argument("--harness", choices=["claude", "agy"], required=True)
    parser.add_argument("--mode", choices=["mcp", "cli"], default="mcp")
    parser.add_argument("--model", default=None)
    parser.add_argument("--tasks", default="all", help="Comma-separated task ids or 'all'")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    ensure_repos_ready()

    selected = TASKS if args.tasks == "all" else [t for t in TASKS if t["id"] in args.tasks.split(",")]
    runs = []

    for rep in range(1, args.repeats + 1):
        for idx, task in enumerate(selected):
            repo_dir = BENCH_BASE / task["repo"]
            arms = ("native", "mesh") if (rep + idx) % 2 == 1 else ("mesh", "native")
            for arm in arms:
                print(f"[{args.harness}:{args.mode}] {task['id']} rep={rep} arm={arm}...", file=sys.stderr, flush=True)
                prompt = build_prompt(task, arm, args.harness, args.mode, repo_dir)
                if args.harness == "claude":
                    res = run_claude(repo_dir, prompt, arm, args.model, args.timeout)
                else:
                    res = run_agy(repo_dir, prompt, arm, args.mode, args.model, args.timeout)
                resp_l = (res.get("response") or "").lower()
                hits = sum(1 for c in task["checks"] if c.lower() in resp_l)
                row = {
                    "task": task["id"],
                    "rep": rep,
                    "arm": arm,
                    "checks": f"{hits}/{len(task['checks'])}",
                    **res,
                }
                runs.append(row)
                print(
                    f"  -> {row['status']} checks={row['checks']} {row['seconds']}s "
                    f"calls={row['calls']} in={row['input_tokens']:,} "
                    f"cached={row['cached_tokens']:,} uncached={row['uncached_tokens']:,} "
                    f"out={row['output_tokens']:,} bytes={row['result_bytes']:,}",
                    file=sys.stderr,
                    flush=True,
                )

    def summarize(arm_name: str) -> dict:
        sub = [r for r in runs if r["arm"] == arm_name and r["status"] == "SUCCESS"]
        return {
            "completed": f"{len(sub)}/{len([r for r in runs if r['arm'] == arm_name])}",
            "seconds_sum": round(sum(r["seconds"] for r in sub), 2),
            "calls": sum(r["calls"] for r in sub),
            "result_bytes": sum(r["result_bytes"] for r in sub),
            "input_tokens": sum(r["input_tokens"] for r in sub),
            "cached_tokens": sum(r["cached_tokens"] for r in sub),
            "uncached_tokens": sum(r["uncached_tokens"] for r in sub),
            "output_tokens": sum(r["output_tokens"] for r in sub),
            "cost_usd": round(sum(r.get("cost_usd", 0.0) for r in sub), 5),
        }

    report = {
        "harness": args.harness,
        "mode": args.mode,
        "model": args.model,
        "commit": subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=str(REPO_ROOT), text=True).strip(),
        "summary": {"native": summarize("native"), "mesh": summarize("mesh")},
        "runs": runs,
    }
    Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report["summary"], indent=2))


if __name__ == "__main__":
    main()
