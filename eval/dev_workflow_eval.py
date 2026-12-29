#!/usr/bin/env python3
"""
Publication-Grade Realistic 4-Turn Developer Lifecycle A/B Evaluation:
  Onboarding -> Feature Implementation + Unit Tests -> Colleague Merge + Review Follow-Up -> PR Summary

Controls for LLM prompt-cache warming & order bias:
  1. Runs a throwaway system-prompt warmup call before any measured session so the
     harness's static system prompt / built-in tool cache is warm from Run 1.
  2. Uses ABBA counterbalanced repeats per repo (`native -> codemesh` on odd reps,
     `codemesh -> native` on even reps) so both arms get identical order exposure.
  3. Runs every session in an isolated temp workspace so zero repo/conversation tokens
     bleed across arms via prompt cache.
  4. Tracks exact `cache_creation_input_tokens`, `cache_read_input_tokens`,
     `raw_input_tokens`, `output_tokens`, cumulative `session_cost_usd`,
     `codemesh_cli_calls`, and `hook_intercepts`.
  5. Independently executes each repo's real test suite (`go test`, `vp test`) after
     each session finishes.
"""

import argparse
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CODEMESH_CLI = REPO_ROOT / "dist" / "cli.js"
BENCH_BASE = Path("/tmp/codemesh-oss-bench")

WORKFLOWS = {
    "gin": {
        "source": BENCH_BASE / "gin",
        "symlink_node_modules": False,
        "colleague_edit_file": "context.go",
        "colleague_shift_lines": [
            "// --- colleague housekeeping note ---",
            "// Maintained for HTTP/1.1 & HTTP/2 context compatibility.",
            "// Reviewed: accessor contracts preserved.",
            "// --- end note ---",
            "",
        ],
        "verify_cmd": ["go", "test", "-count=1", "."],
        "required_symbols": ["GetStringOrDefault", "ByTypeFirst", "HasErrorType"],
        "turns": [
            (
                "t1_onboard",
                "I'm onboarding onto this repository. Explain how request context key-value storage (`Keys`), "
                "typed getters, and error accumulation/abortion work across `Context` and `Error`. "
                "Point to the exact files and key methods I'll touch if I add a new typed getter and an error helper. "
                "Keep your summary concise (under 180 words).",
            ),
            (
                "t2_implement",
                "Implement two features with unit tests and run `go test -count=1 .` until all tests pass:\n"
                "1. Add `func (c *Context) GetStringOrDefault(key any, defaultVal string) string` that returns the "
                "stored string if the key exists and holds a `string`, otherwise returns `defaultVal`.\n"
                "2. Add `func (a errorMsgs) ByTypeFirst(typ ErrorType) *Error` that returns the first `*Error` matching "
                "`typ` (same bitmask matching as `ByType`), or `nil` if none matches.\n"
                "Do not break any existing behavior or tests.",
            ),
            (
                "t3_review_followup",
                "A colleague just merged a small non-conflicting header comment into `context.go` (already on disk), "
                "and code review asked for two follow-ups:\n"
                "1. Verify `GetStringOrDefault` returns `\"\"` (not `defaultVal`) when a key exists with an empty string `\"\"`, "
                "and add explicit test coverage for empty string vs missing key vs non-string value.\n"
                "2. Add `func (c *Context) HasErrorType(typ ErrorType) bool` delegating to `c.Errors.ByTypeFirst(typ) != nil`, "
                "with unit tests.\n"
                "Run `go test -count=1 .` and confirm everything passes.",
            ),
            (
                "t4_pr_summary",
                "Verify the final implementation and exact current line numbers of `GetStringOrDefault`, `HasErrorType`, "
                "and `ByTypeFirst` in the working tree, and write a concise PR summary under 120 words.",
            ),
        ],
    },
    "hono": {
        "source": BENCH_BASE / "hono",
        "symlink_node_modules": True,
        "colleague_edit_file": "src/context.ts",
        "colleague_shift_lines": [
            "// --- colleague housekeeping note ---",
            "// Response builder pipeline invariants verified.",
            "// Streaming & NDJSON helpers share finalize semantics.",
            "// --- end note ---",
            "",
        ],
        "verify_cmd": ["npx", "vp", "test", "--run", "src/context.test.ts"],
        "required_symbols": ["jsonl"],
        "turns": [
            (
                "t1_onboard",
                "I'm onboarding onto Hono. Explain how `Context` builds responses (`text`, `json`, `header`), "
                "how `finalized` works, and how `HonoBase` dispatches requests through `compose`. "
                "Cite exact files and key methods. Keep it concise (under 180 words).",
            ),
            (
                "t2_implement",
                "Add a new method `jsonl(items: Iterable<unknown>, status?: ContentfulStatusCode, headers?: HeaderRecord): Response` "
                "on `Context` in `src/context.ts` that serializes each item with `JSON.stringify` joined by `\\n` "
                "(trailing `\\n` when non-empty, empty string when empty) with `Content-Type: application/x-ndjson; charset=UTF-8`, "
                "using the same response-building pipeline as `text`/`json` so headers and `finalized` behave consistently. "
                "Add unit tests in `src/context.test.ts` and run `npx vp test --run src/context.test.ts` until green.",
            ),
            (
                "t3_review_followup",
                "A colleague just merged a small non-conflicting header comment into `src/context.ts` (already on disk), "
                "and code review asked for two follow-ups:\n"
                "1. Ensure `c.jsonl` preserves a user-specified `Content-Type` header if already set via `c.header('Content-Type', ...)` "
                "or passed in `headers` (check how `c.text`/`c.json` handle custom headers and match cleanly), with a unit test.\n"
                "2. Add an end-to-end test in `src/context.test.ts` calling `c.jsonl` inside a `new Hono()` route with middleware "
                "that sets a custom response header, and run `npx vp test --run src/context.test.ts` until all tests pass.",
            ),
            (
                "t4_pr_summary",
                "Verify the final `jsonl` method and its tests in the current working tree, cite their exact current line numbers, "
                "and write a concise PR summary under 120 words.",
            ),
        ],
    },
}


def warmup_claude(model: str) -> None:
    """Warm up static Claude Code system prompt / built-in tool schema cache once before Run 1."""
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    print(f"[warmup] priming static system-prompt cache for claude ({model})...", file=sys.stderr, flush=True)
    subprocess.run(
        [
            claude_bin,
            "-p",
            "Reply with exactly: READY",
            "--output-format",
            "json",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            '{"mcpServers":{}}',
            "--permission-mode",
            "bypassPermissions",
            "--model",
            model,
        ],
        cwd=str(REPO_ROOT),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )


def prepare_workspace(wf_name: str, arm: str, rep: int) -> Path:
    wf = WORKFLOWS[wf_name]
    src: Path = wf["source"]
    tmp = Path(tempfile.mkdtemp(prefix=f"cm-devwf-{wf_name}-r{rep}-{arm}-"))
    repo = tmp / "repo"

    def ignore_fn(d: str, names: list[str]) -> list[str]:
        skip = []
        if Path(d) == src:
            if ".codemesh" in names:
                skip.append(".codemesh")
            if wf["symlink_node_modules"] and "node_modules" in names:
                skip.append("node_modules")
        return skip

    shutil.copytree(src, repo, symlinks=True, ignore=ignore_fn)
    if wf["symlink_node_modules"] and (src / "node_modules").exists():
        os.symlink(src / "node_modules", repo / "node_modules")

    subprocess.run(["git", "checkout", "--", "."], cwd=str(repo), check=True, stdout=subprocess.DEVNULL)

    if arm == "codemesh":
        subprocess.run(
            ["node", str(CODEMESH_CLI), "index"],
            cwd=str(repo),
            env={**os.environ, "CODEMESH_PROJECT_ROOT": str(repo)},
            check=True,
            stdout=subprocess.DEVNULL,
        )
    return repo


def apply_colleague_edit(repo: Path, rel_path: str, shift_lines: list[str]) -> None:
    target = repo / rel_path
    orig = target.read_text(encoding="utf-8")
    updated = "\n".join(shift_lines) + "\n" + orig
    target.write_text(updated, encoding="utf-8")


def run_workflow(wf_name: str, arm: str, rep: int, order_pos: int, model: str) -> dict:
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    wf = WORKFLOWS[wf_name]
    repo = prepare_workspace(wf_name, arm, rep)

    settings = None
    if arm == "codemesh":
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
    verify_passed = False
    verify_output = ""
    diff_stat = ""
    symbols_found: list[str] = []

    try:
        for i, (tid, base_prompt) in enumerate(wf["turns"]):
            if i == 2:
                apply_colleague_edit(repo, wf["colleague_edit_file"], wf["colleague_shift_lines"])

            prompt = base_prompt
            if i == 0 and arm == "codemesh":
                prompt = (
                    f"Note: This repo has a pre-built Codemesh v2.2 navigation index. For large-repo orientation or "
                    f"batch symbol/call-graph lookups, you may optionally use `CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} "
                    f"atlas|locate -q ...|outline|graph|tx diff` via Bash alongside native Read/Edit/Grep. "
                    f"A transparent Read-ledger hook is also active.\n\n{base_prompt}"
                )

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
                timeout=240,
            )
            wall_s = round(time.perf_counter() - t0, 2)

            tool_bytes = 0
            tools: dict[str, int] = {}
            codemesh_cli_calls = 0
            hook_intercepts = 0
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
                            if n == "Bash":
                                cmd_arg = str((blk.get("input") or {}).get("command", ""))
                                if "cli.js" in cmd_arg or "codemesh" in cmd_arg:
                                    codemesh_cli_calls += 1
                elif t == "user":
                    for blk in (ev.get("message", {}).get("content") or []):
                        if isinstance(blk, dict) and blk.get("type") == "tool_result":
                            c = blk.get("content", "")
                            s_c = c if isinstance(c, str) else json.dumps(c)
                            if "[codemesh mvcc" in s_c:
                                hook_intercepts += 1
                            tool_bytes += len(s_c.encode("utf-8"))
                elif t == "result":
                    res_ev = ev
                    if ev.get("session_id"):
                        session_id = ev["session_id"]

            u = (res_ev or {}).get("usage", {})
            in_raw = int(u.get("input_tokens", 0))
            cc = int(u.get("cache_creation_input_tokens", 0))
            cr = int(u.get("cache_read_input_tokens", 0))
            out_tok = int(u.get("output_tokens", 0))
            cum_usd = round(float((res_ev or {}).get("total_cost_usd") or 0.0), 5)
            prev_usd = turns_out[-1]["cumulative_cost_usd"] if turns_out else 0.0
            turn_usd = round(max(0.0, cum_usd - prev_usd), 5)

            row = {
                "turn": tid,
                "status": "SUCCESS" if (res_ev and not res_ev.get("is_error")) else "ERROR",
                "seconds": round(((res_ev or {}).get("duration_ms") or wall_s * 1000) / 1000.0, 2),
                "num_turns": int((res_ev or {}).get("num_turns") or 0),
                "calls": sum(tools.values()),
                "tools": tools,
                "codemesh_cli_calls": codemesh_cli_calls,
                "hook_intercepts": hook_intercepts,
                "tool_bytes": tool_bytes,
                "input_tokens": in_raw + cc + cr,
                "cached_tokens": cr,
                "cache_creation_tokens": cc,
                "raw_input_tokens": in_raw,
                "uncached_tokens": in_raw + cc,
                "output_tokens": out_tok,
                "turn_cost_usd": turn_usd,
                "cumulative_cost_usd": cum_usd,
                "response": (res_ev or {}).get("result", ""),
            }
            turns_out.append(row)
            print(
                f"  [{wf_name}:r{rep}:pos{order_pos}:{arm}] {tid}: {row['status']} {row['seconds']}s "
                f"turns={row['num_turns']} calls={row['calls']} cm_cli={codemesh_cli_calls} hooks={hook_intercepts} "
                f"in={row['input_tokens']:,} cc={cc:,} cr={cr:,} out={out_tok:,} +${turn_usd:.4f} (cum ${cum_usd:.4f})",
                file=sys.stderr,
                flush=True,
            )

        vproc = subprocess.run(
            wf["verify_cmd"],
            cwd=str(repo),
            capture_output=True,
            text=True,
            timeout=120,
        )
        verify_passed = vproc.returncode == 0
        verify_output = (vproc.stdout + "\n" + vproc.stderr).strip()[-400:]
        diff_txt = subprocess.check_output(["git", "diff"], cwd=str(repo), text=True)
        diff_stat = subprocess.check_output(["git", "diff", "--stat"], cwd=str(repo), text=True).strip()
        symbols_found = [sym for sym in wf["required_symbols"] if sym in diff_txt]
        print(
            f"  [{wf_name}:r{rep}:{arm}] VERIFY: passed={verify_passed} symbols={symbols_found}/{wf['required_symbols']}",
            file=sys.stderr,
            flush=True,
        )
    finally:
        shutil.rmtree(repo.parent, ignore_errors=True)

    return {
        "workflow": wf_name,
        "rep": rep,
        "order_pos": order_pos,
        "arm": arm,
        "verify_passed": verify_passed,
        "symbols_found": symbols_found,
        "required_symbols": wf["required_symbols"],
        "diff_stat": diff_stat,
        "verify_tail": verify_output,
        "turns": turns_out,
        "totals": {
            "seconds": round(sum(t["seconds"] for t in turns_out), 2),
            "llm_turns": sum(t["num_turns"] for t in turns_out),
            "calls": sum(t["calls"] for t in turns_out),
            "codemesh_cli_calls": sum(t["codemesh_cli_calls"] for t in turns_out),
            "hook_intercepts": sum(t["hook_intercepts"] for t in turns_out),
            "tool_bytes": sum(t["tool_bytes"] for t in turns_out),
            "input_tokens": sum(t["input_tokens"] for t in turns_out),
            "cached_tokens": sum(t["cached_tokens"] for t in turns_out),
            "cache_creation_tokens": sum(t["cache_creation_tokens"] for t in turns_out),
            "uncached_tokens": sum(t["uncached_tokens"] for t in turns_out),
            "output_tokens": sum(t["output_tokens"] for t in turns_out),
            "session_cost_usd": turns_out[-1]["cumulative_cost_usd"] if turns_out else 0.0,
            "t1_cache_creation": turns_out[0]["cache_creation_tokens"] if turns_out else 0,
            "t1_cached": turns_out[0]["cached_tokens"] if turns_out else 0,
        },
    }


def aggregate(runs: list[dict]) -> dict:
    def mean(k: str) -> float:
        return round(statistics.mean(r["totals"][k] for r in runs), 5)

    def tot(k: str) -> float:
        return round(sum(r["totals"][k] for r in runs), 5)

    return {
        "n": len(runs),
        "all_verified": all(r["verify_passed"] for r in runs),
        "sum_seconds": tot("seconds"),
        "mean_seconds": mean("seconds"),
        "sum_llm_turns": int(tot("llm_turns")),
        "sum_calls": int(tot("calls")),
        "sum_codemesh_cli_calls": int(tot("codemesh_cli_calls")),
        "sum_hook_intercepts": int(tot("hook_intercepts")),
        "sum_input_tokens": int(tot("input_tokens")),
        "sum_cached_tokens": int(tot("cached_tokens")),
        "sum_cache_creation_tokens": int(tot("cache_creation_tokens")),
        "sum_uncached_tokens": int(tot("uncached_tokens")),
        "sum_output_tokens": int(tot("output_tokens")),
        "sum_session_cost_usd": tot("session_cost_usd"),
        "mean_session_cost_usd": mean("session_cost_usd"),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="ABBA Counterbalanced 4-Turn Developer Lifecycle A/B Eval")
    parser.add_argument("--workflows", default="gin,hono")
    parser.add_argument("--model", default="sonnet")
    parser.add_argument("--repeats", type=int, default=2, help="Number of ABBA counterbalanced pairs per repo")
    parser.add_argument("--skip-warmup", action="store_true")
    parser.add_argument("--out", default="/tmp/dev_workflow_abba.json")
    args = parser.parse_args()

    if not args.skip_warmup:
        warmup_claude(args.model)

    all_runs: list[dict] = []
    for wf_name in [w.strip() for w in args.workflows.split(",") if w.strip()]:
        for rep in range(1, args.repeats + 1):
            # ABBA counterbalancing: rep 1 = native -> codemesh, rep 2 = codemesh -> native, etc.
            arms = ("native", "codemesh") if rep % 2 == 1 else ("codemesh", "native")
            print(f"\n=== {wf_name.upper()} rep {rep}/{args.repeats} (order: {arms[0]} -> {arms[1]}) ===", file=sys.stderr, flush=True)
            for pos, arm in enumerate(arms, start=1):
                all_runs.append(run_workflow(wf_name, arm, rep, pos, args.model))

    by_wf = {}
    for wf_name in [w.strip() for w in args.workflows.split(",") if w.strip()]:
        by_wf[wf_name] = {
            "native": aggregate([r for r in all_runs if r["workflow"] == wf_name and r["arm"] == "native"]),
            "codemesh": aggregate([r for r in all_runs if r["workflow"] == wf_name and r["arm"] == "codemesh"]),
        }

    overall = {
        "native": aggregate([r for r in all_runs if r["arm"] == "native"]),
        "codemesh": aggregate([r for r in all_runs if r["arm"] == "codemesh"]),
    }

    report = {
        "model": args.model,
        "repeats": args.repeats,
        "warmup": not args.skip_warmup,
        "overall": overall,
        "by_workflow": by_wf,
        "runs": all_runs,
    }
    Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"overall": overall, "by_workflow": by_wf}, indent=2))


if __name__ == "__main__":
    main()
