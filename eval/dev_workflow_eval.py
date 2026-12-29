#!/usr/bin/env python3
"""
Realistic End-to-End Developer Workflow A/B Evaluation:
  Onboarding -> Feature Implementation + Unit Tests -> Colleague Edit + Review Follow-Up -> PR Summary

Compares stock native Claude Code vs Claude Code + Codemesh v2.2 (CLI + Zero-Turn MVCC Read Hook)
on TWO real open-source repositories with REAL local test suites:
  1. `gin`  (Go, 105 files, `go test -count=1 .`)
  2. `hono` (TypeScript, 418 files, `npx vp test --run src/context.test.ts`)

No artificial "read lines 1-400 twice" instructions: the agent chooses all tools organically.
An independent post-run verifier executes the real test suite and checks symbol/test presence.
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


def prepare_workspace(wf_name: str, arm: str) -> Path:
    wf = WORKFLOWS[wf_name]
    src: Path = wf["source"]
    tmp = Path(tempfile.mkdtemp(prefix=f"cm-devwf-{wf_name}-{arm}-"))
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
    # Insert shift comment block at line 1 (safe in Go before package? No! In Go comments before `package` are 100% valid!)
    updated = "\n".join(shift_lines) + "\n" + orig
    target.write_text(updated, encoding="utf-8")


def run_workflow(wf_name: str, arm: str, model: str) -> dict:
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    wf = WORKFLOWS[wf_name]
    repo = prepare_workspace(wf_name, arm)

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
            row = {
                "turn": tid,
                "status": "SUCCESS" if (res_ev and not res_ev.get("is_error")) else "ERROR",
                "seconds": round(((res_ev or {}).get("duration_ms") or wall_s * 1000) / 1000.0, 2),
                "num_turns": int((res_ev or {}).get("num_turns") or 0),
                "calls": sum(tools.values()),
                "tools": tools,
                "hook_intercepts": hook_intercepts,
                "tool_bytes": tool_bytes,
                "input_tokens": in_raw + cc + cr,
                "cached_tokens": cr,
                "uncached_tokens": in_raw + cc,
                "output_tokens": out_tok,
                "cost_usd": round(float((res_ev or {}).get("total_cost_usd") or 0.0), 5),
                "response": (res_ev or {}).get("result", ""),
            }
            turns_out.append(row)
            print(
                f"  [{wf_name}:{arm}] {tid}: {row['status']} {row['seconds']}s llm_turns={row['num_turns']} "
                f"calls={row['calls']} hooks={hook_intercepts} bytes={tool_bytes:,} "
                f"in={row['input_tokens']:,} uncached={row['uncached_tokens']:,} out={out_tok:,} "
                f"${row['cost_usd']:.4f} tools={tools}",
                file=sys.stderr,
                flush=True,
            )

        # Independent automated verification: real test suite + symbol check + git diff stat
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
            f"  [{wf_name}:{arm}] VERIFY: passed={verify_passed} symbols={symbols_found}/{wf['required_symbols']}",
            file=sys.stderr,
            flush=True,
        )
    finally:
        shutil.rmtree(repo.parent, ignore_errors=True)

    return {
        "workflow": wf_name,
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
            "hook_intercepts": sum(t["hook_intercepts"] for t in turns_out),
            "tool_bytes": sum(t["tool_bytes"] for t in turns_out),
            "input_tokens": sum(t["input_tokens"] for t in turns_out),
            "cached_tokens": sum(t["cached_tokens"] for t in turns_out),
            "uncached_tokens": sum(t["uncached_tokens"] for t in turns_out),
            "output_tokens": sum(t["output_tokens"] for t in turns_out),
            "session_cost_usd": turns_out[-1]["cost_usd"] if turns_out else 0.0,
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Realistic 4-turn Developer Onboarding + Feature + Review A/B Eval")
    parser.add_argument("--workflows", default="gin,hono")
    parser.add_argument("--model", default="sonnet")
    parser.add_argument("--out", default="/tmp/dev_workflow_ab.json")
    args = parser.parse_args()

    results = {}
    for idx, wf_name in enumerate(args.workflows.split(",")):
        wf_name = wf_name.strip()
        print(f"\n=== WORKFLOW: {wf_name} (4-turn real developer lifecycle) ===", file=sys.stderr, flush=True)
        arms = ("native", "codemesh") if idx % 2 == 0 else ("codemesh", "native")
        wf_res = {}
        for arm in arms:
            wf_res[arm] = run_workflow(wf_name, arm, args.model)
        results[wf_name] = wf_res

    Path(args.out).write_text(json.dumps(results, indent=2), encoding="utf-8")
    summary = {
        wf: {
            arm: {
                "verify_passed": data["verify_passed"],
                "symbols": f"{len(data['symbols_found'])}/{len(data['required_symbols'])}",
                **data["totals"],
            }
            for arm, data in arms_data.items()
        }
        for wf, arms_data in results.items()
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
