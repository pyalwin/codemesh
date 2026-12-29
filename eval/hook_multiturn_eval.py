#!/usr/bin/env python3
"""
Live Multi-Turn Repeated-Read & Post-Edit A/B Benchmark for the Codemesh MVCC
Read-Ledger Harness Hook (`codemesh hook`) on BOTH:
  - Claude Code (`claude -p` + `--resume <session_id>`, PreToolUse/PostToolUse/PreCompact)
  - Antigravity CLI (`agy -p` + `--resume <conversation_id>`, PostToolUse `overwriteResult`)

Zero MCP tool schemas, identical prompts across Native vs Hook arms:
  Turn 1: Read context.go L1-400 (cold first read -> pass-through + ledger record)
  Turn 2: Re-read context.go L1-400 unchanged -> Hook returns ~180B [UNCHANGED]
  [External disk edit: apply delta.patch (+2L shift + MustGet/GetString body edits)]
  Turn 3: Re-read context.go L1-400 after edit -> Hook returns ~700B [MVCC DELTA + inline bodies]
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
CODEMESH_CLI = REPO_ROOT / "dist" / "cli.js"
GIN_SOURCE = Path("/tmp/codemesh-oss-bench/gin")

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

TURN_PROMPTS = [
    (
        "t1_initial_read",
        "Use your native file reader tool (`Read` or `read_file`, do NOT use bash/shell) on `context.go` "
        "lines 1 to 400. Concisely state the line ranges and behavior of `Context.MustGet`, `Context.GetString`, "
        "and `Context.AbortWithError`. Under 100 words.",
        ["MustGet", "GetString", "AbortWithError"],
    ),
    (
        "t2_unchanged_reread",
        "Re-read `context.go` lines 1 to 400 using your native file reader (`Read` or `read_file`, not bash) "
        "to double-check whether `Context.Error` panics when `err == nil`, and cite the exact panic string "
        "and line number. Under 80 words.",
        ["err is nil", "264"],
    ),
    (
        "t3_post_edit_reread",
        "A colleague just edited `context.go` on disk. Re-read `context.go` lines 1 to 400 with your native "
        "file reader (`Read` or `read_file`, not bash) and report the exact new behavior and current line "
        "numbers of `Context.MustGet` and `Context.GetString`. Under 100 words.",
        ["MustGet", "nil", "GetString", "307", "322"],
    ),
]


def prepare_workspace(prefix: str, with_agy_hook: bool = False) -> Path:
    dst = Path(tempfile.mkdtemp(prefix=f"cm-hook-eval-{prefix}-"))
    shutil.copytree(GIN_SOURCE, dst / "repo", symlinks=True)
    repo = dst / "repo"
    subprocess.run(["git", "checkout", "--", "."], cwd=str(repo), check=True, stdout=subprocess.DEVNULL)
    if (repo / ".codemesh").exists():
        shutil.rmtree(repo / ".codemesh")
    subprocess.run(
        ["node", str(CODEMESH_CLI), "index"],
        cwd=str(repo),
        env={**os.environ, "CODEMESH_PROJECT_ROOT": str(repo)},
        check=True,
        stdout=subprocess.DEVNULL,
    )
    if with_agy_hook:
        agents_dir = repo / ".agents"
        agents_dir.mkdir(exist_ok=True)
        hook_cfg = {
            "codemesh-mvcc-read-ledger": {
                "PostToolUse": [
                    {
                        "matcher": "read_file|view_file",
                        "hooks": [
                            {
                                "type": "command",
                                "command": f"node {CODEMESH_CLI} hook",
                                "timeout": 10,
                            }
                        ],
                    }
                ]
            }
        }
        (agents_dir / "hooks.json").write_text(json.dumps(hook_cfg, indent=2), encoding="utf-8")
    return repo


def run_claude_session(arm: str, model: str) -> dict:
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    repo = prepare_workspace(f"claude-{arm}")
    settings = None
    if arm == "hook":
        cmd_str = f"node {CODEMESH_CLI} hook"
        settings = {
            "hooks": {
                "PreToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": cmd_str}]}],
                "PostToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": cmd_str}]}],
                "PreCompact": [{"matcher": "*", "hooks": [{"type": "command", "command": cmd_str}]}],
            }
        }

    session_id = None
    turns_out = []
    try:
        for i, (tid, prompt, checks) in enumerate(TURN_PROMPTS):
            if i == 2:
                # Apply colleague's disk edit before Turn 3
                subprocess.run(["git", "apply", "-"], input=DELTA_PATCH, text=True, cwd=str(repo), check=True)

            cmd = [
                claude_bin,
                "-p",
                prompt,
                "--output-format",
                "stream-json",
                "--verbose",
                "--strict-mcp-config",
                "--mcp-config",
                '{"mcpServers":{}}',
                "--permission-mode",
                "bypassPermissions",
                "--model",
                model,
            ]
            if session_id:
                cmd.extend(["--resume", session_id])
            if settings:
                cmd.extend(["--settings", json.dumps(settings)])

            t0 = time.perf_counter()
            proc = subprocess.run(
                cmd,
                cwd=str(repo),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=120,
            )
            wall_s = round(time.perf_counter() - t0, 2)

            tool_bytes = 0
            tools: dict[str, int] = {}
            res_ev = None
            for line in proc.stdout.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("session_id") and not session_id:
                    session_id = ev["session_id"]
                t = ev.get("type")
                if t == "assistant":
                    for blk in (ev.get("message", {}).get("content") or []):
                        if isinstance(blk, dict) and blk.get("type") == "tool_use":
                            n = blk.get("name", "unknown")
                            tools[n] = tools.get(n, 0) + 1
                elif t == "user":
                    for blk in (ev.get("message", {}).get("content") or []):
                        if isinstance(blk, dict) and blk.get("type") == "tool_result":
                            c = blk.get("content", "")
                            tool_bytes += len(c.encode("utf-8")) if isinstance(c, str) else len(json.dumps(c).encode("utf-8"))
                elif t == "result":
                    res_ev = ev
                    if ev.get("session_id"):
                        session_id = ev["session_id"]

            u = (res_ev or {}).get("usage", {})
            in_raw = int(u.get("input_tokens", 0))
            cc = int(u.get("cache_creation_input_tokens", 0))
            cr = int(u.get("cache_read_input_tokens", 0))
            out_tok = int(u.get("output_tokens", 0))
            resp_txt = (res_ev or {}).get("result", "")
            hits = sum(1 for c in checks if c.lower() in resp_txt.lower())
            row = {
                "turn": tid,
                "status": "SUCCESS" if (res_ev and not res_ev.get("is_error")) else "ERROR",
                "checks": f"{hits}/{len(checks)}",
                "seconds": round(((res_ev or {}).get("duration_ms") or wall_s * 1000) / 1000.0, 2),
                "tool_bytes": tool_bytes,
                "tools": tools,
                "input_tokens": in_raw + cc + cr,
                "cached_tokens": cr,
                "uncached_tokens": in_raw + cc,
                "output_tokens": out_tok,
                "cost_usd": round(float((res_ev or {}).get("total_cost_usd") or 0.0), 5),
                "response": resp_txt,
            }
            turns_out.append(row)
            print(
                f"  [claude:{arm}] {tid}: {row['status']} checks={row['checks']} {row['seconds']}s "
                f"bytes={tool_bytes:,} in={row['input_tokens']:,} uncached={row['uncached_tokens']:,} "
                f"out={out_tok:,} ${row['cost_usd']:.4f} tools={tools}",
                file=sys.stderr,
                flush=True,
            )
    finally:
        shutil.rmtree(repo.parent, ignore_errors=True)

    return {
        "arm": arm,
        "turns": turns_out,
        "totals": {
            "seconds": round(sum(t["seconds"] for t in turns_out), 2),
            "tool_bytes": sum(t["tool_bytes"] for t in turns_out),
            "input_tokens": sum(t["input_tokens"] for t in turns_out),
            "cached_tokens": sum(t["cached_tokens"] for t in turns_out),
            "uncached_tokens": sum(t["uncached_tokens"] for t in turns_out),
            "output_tokens": sum(t["output_tokens"] for t in turns_out),
            "session_cost_usd": turns_out[-1]["cost_usd"] if turns_out else 0.0,
            "t2_t3_tool_bytes": sum(t["tool_bytes"] for t in turns_out[1:]),
            "t2_t3_uncached": sum(t["uncached_tokens"] for t in turns_out[1:]),
            "t2_t3_cost_usd": round((turns_out[-1]["cost_usd"] - turns_out[0]["cost_usd"]), 5) if len(turns_out) >= 2 else 0.0,
        },
    }


def run_agy_session(arm: str, model: str) -> dict:
    agy_bin = shutil.which("agy") or str(Path.home() / ".local" / "bin" / "agy")
    repo = prepare_workspace(f"agy-{arm}", with_agy_hook=(arm == "hook"))
    conv_id = None
    turns_out = []
    try:
        for i, (tid, prompt, checks) in enumerate(TURN_PROMPTS):
            if i == 2:
                subprocess.run(["git", "apply", "-"], input=DELTA_PATCH, text=True, cwd=str(repo), check=True)

            cmd = [
                agy_bin,
                "-p",
                prompt,
                "--output-format",
                "stream-json",
                "--dangerously-skip-permissions",
                "--print-timeout",
                "120s",
                "--model",
                model,
            ]
            if conv_id:
                cmd.extend(["--conversation", conv_id])

            t0 = time.perf_counter()
            proc = subprocess.run(
                cmd,
                cwd=str(repo),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=150,
            )
            wall_s = round(time.perf_counter() - t0, 2)

            seen: dict[int, dict] = {}
            res = None
            for line in proc.stdout.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("conversation_id") and not conv_id:
                    conv_id = ev["conversation_id"]
                et = ev.get("event")
                if et == "step_update":
                    su = ev.get("step_update", {})
                    st = su.get("step_type")
                    if st not in ("user_input", "planner_response", "thought", "error_message", "agent_response"):
                        ti = su.get("tool_info", {}) or {}
                        out = ti.get("output", "")
                        ob = len(out.encode("utf-8")) if isinstance(out, str) else len(json.dumps(out).encode("utf-8"))
                        seen[su.get("step_index")] = {"name": su.get("tool_name") or ti.get("name") or st, "bytes": ob}
                elif et == "result":
                    res = ev.get("result", {})
                    if res.get("conversation_id"):
                        conv_id = res["conversation_id"]

            tools: dict[str, int] = {}
            tool_bytes = 0
            for s in seen.values():
                tools[s["name"]] = tools.get(s["name"], 0) + 1
                tool_bytes += s["bytes"]

            u = (res or {}).get("usage", {})
            unc = int(u.get("input_tokens", 0))
            cr = int(u.get("cache_read_tokens", 0))
            out_tok = int(u.get("output_tokens", 0))
            resp_txt = (res or {}).get("response", "")
            hits = sum(1 for c in checks if c.lower() in resp_txt.lower())
            row = {
                "turn": tid,
                "status": (res or {}).get("status", "ERROR"),
                "checks": f"{hits}/{len(checks)}",
                "seconds": round(float((res or {}).get("duration_seconds") or wall_s), 2),
                "tool_bytes": tool_bytes,
                "tools": tools,
                "input_tokens": unc + cr,
                "cached_tokens": cr,
                "uncached_tokens": unc,
                "output_tokens": out_tok,
                "response": resp_txt,
            }
            turns_out.append(row)
            print(
                f"  [agy:{arm}] {tid}: {row['status']} checks={row['checks']} {row['seconds']}s "
                f"bytes={tool_bytes:,} in={row['input_tokens']:,} cached={cr:,} uncached={unc:,} "
                f"out={out_tok:,} tools={tools}",
                file=sys.stderr,
                flush=True,
            )
    finally:
        shutil.rmtree(repo.parent, ignore_errors=True)

    return {
        "arm": arm,
        "turns": turns_out,
        "totals": {
            "seconds": round(sum(t["seconds"] for t in turns_out), 2),
            "tool_bytes": sum(t["tool_bytes"] for t in turns_out),
            "input_tokens": sum(t["input_tokens"] for t in turns_out),
            "cached_tokens": sum(t["cached_tokens"] for t in turns_out),
            "uncached_tokens": sum(t["uncached_tokens"] for t in turns_out),
            "output_tokens": sum(t["output_tokens"] for t in turns_out),
            "t2_t3_tool_bytes": sum(t["tool_bytes"] for t in turns_out[1:]),
            "t2_t3_uncached": sum(t["uncached_tokens"] for t in turns_out[1:]),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Live multi-turn MVCC Read-Ledger hook A/B eval")
    parser.add_argument("--claude-model", default="sonnet")
    parser.add_argument("--agy-model", default="gemini-helium-medium")
    parser.add_argument("--out", default="/tmp/hook_multiturn_ab.json")
    args = parser.parse_args()

    print("=== Claude Code Multi-Turn (3 turns: cold -> unchanged re-read -> post-edit re-read) ===", file=sys.stderr)
    c_native = run_claude_session("native", args.claude_model)
    c_hook = run_claude_session("hook", args.claude_model)

    print("\n=== Antigravity CLI (Gemini Helium) Multi-Turn (3 turns) ===", file=sys.stderr)
    a_native = run_agy_session("native", args.agy_model)
    a_hook = run_agy_session("hook", args.agy_model)

    report = {
        "claude": {"model": args.claude_model, "native": c_native, "hook": c_hook},
        "agy": {"model": args.agy_model, "native": a_native, "hook": a_hook},
    }
    Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({
        "claude_native": c_native["totals"],
        "claude_hook": c_hook["totals"],
        "agy_native": a_native["totals"],
        "agy_hook": a_hook["totals"],
    }, indent=2))


if __name__ == "__main__":
    main()
