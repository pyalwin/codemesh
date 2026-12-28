#!/usr/bin/env python3
"""
Turnkey Live A/B Evaluation Harness for Antigravity CLI (`agy`).

Compares paired runs on real open-source repositories:
  - Arm A (baseline): Native agy tools only (grep_search, find_by_name, view_file, rg, git)
  - Arm B (codemesh): Native agy tools + Codemesh v2 MVCC navigation index

Uses the documented headless streaming protocol:
  agy -p <prompt> --output-format stream-json --dangerously-skip-permissions

Captures exact provider-reported usage from the terminal `result` event:
  input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens,
  duration_seconds, num_turns, and per-tool call breakdown.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

CODEMESH_CLI = Path(__file__).resolve().parent.parent / "dist" / "cli.js"

SUITES = {
    "ripgrep": [
        {
            "id": "ripgrep_alternates",
            "kind": "cold_trace",
            "prompt": (
                "Trace where `ErrorKind::TooManyNestedAlternates` is raised in `crates/globset`, what "
                "depth limit enforces it, and trace from `GlobBuilder::build` down to the parser method "
                "that checks this limit. Cite exact file paths and line numbers."
            ),
            "must_include": [
                "crates/globset/src/glob.rs",
                "TooManyNestedAlternates",
                "GlobBuilder",
                "push_alternate",
            ],
        },
    ],
    "pydantic": [
        {
            "id": "pydantic_concept_exploration",
            "kind": "cold_concept",
            "prompt": (
                "In `pydantic/` (excluding `pydantic/v1`), explain how Pydantic detects whether a "
                "Field's `default_factory` accepts a `validated_data` dict argument, which internal "
                "helper checks the callable's signature, where `FieldInfo.get_default` calls it, and "
                "the exact file and line where passing both `default` and `default_factory` raises "
                "`TypeError`. Cite exact file paths, symbol names, and line numbers."
            ),
            "must_include": [
                "pydantic/fields.py",
                "get_default",
                "takes_validated_data_argument",
                "validated_data",
                "cannot specify both default and default_factory",
            ],
        },
    ],
    "pydantic_mvcc": [
        {
            "id": "pydantic_mvcc_post_edit",
            "kind": "mvcc_resume",
            "target_file": "pydantic/fields.py",
            "prompt_template": (
                "A colleague just edited `pydantic/fields.py` in this repository (working tree has "
                "uncommitted edits since baseline checkpoint {base_tx_hint}). Without missing anything, "
                "identify: (1) which exact symbol(s) had their body/implementation semantically modified "
                "vs merely shifted in line numbers, (2) the exact current line range of the modified "
                "method, and (3) what new validation/behavior was added inside that modified method. "
                "Be concise and cite exact symbol names and current line numbers."
            ),
            "must_include": [
                "FieldInfo.get_default",
                "call_default_factory",
                "validated_data",
                "CODEMESH_SENTINEL_CHECK",
            ],
        },
    ],
}


def resolve_agy_bin(explicit: str | None) -> str | None:
    if explicit:
        return explicit if Path(explicit).is_file() else None
    found = shutil.which("agy")
    if found:
        return found
    local_bin = Path.home() / ".local" / "bin" / "agy"
    if local_bin.is_file():
        return str(local_bin)
    return None


def codemesh_sync(repo: Path) -> int:
    out = subprocess.check_output(
        ["node", str(CODEMESH_CLI), "index", "--json"],
        cwd=str(repo),
        env={**os.environ, "CODEMESH_PROJECT_ROOT": str(repo)},
        text=True,
    )
    data = json.loads(out)
    return int(data["txId"])


def build_arm_prompt(base_prompt: str, arm: str, repo: Path, base_tx: int | None = None) -> str:
    if arm == "baseline":
        return (
            "Use your native file viewing, grep/find, and shell tools (e.g. `view_file`, "
            "`grep_search`, `rg`, `git diff`) to answer concisely and accurately. "
            "Do NOT invoke codemesh.\n\n"
            f"Task:\n{base_prompt}"
        )
    mvcc_hint = ""
    if base_tx is not None:
        mvcc_hint = (
            f"  CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} tx diff {base_tx}  "
            "# Shows exact MODIFIED vs MOVED symbols since checkpoint tx\n"
            f"  CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} outline <file> --since-tx {base_tx}\n"
        )
    return (
        "You have a pre-indexed Codemesh v2 MVCC navigation index for this repository. "
        "Use it as your navigation memory to get exact `file:Lstart-Lend` coordinates, call graphs, "
        "and MVCC symbol diffs BEFORE reading source code, then call `view_file` ONLY on the exact "
        "line ranges you need to verify. Batch shell commands in one call with `&&` when helpful.\n"
        "Commands:\n"
        f"  CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} atlas [dir]\n"
        f"  CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} locate \"<query>\" [--path <prefix>]\n"
        f"  CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} outline <file>\n"
        f"  CODEMESH_PROJECT_ROOT={repo} node {CODEMESH_CLI} graph <target> --direction both --depth 2\n"
        f"{mvcc_hint}\n"
        f"Task:\n{base_prompt}"
    )


def run_agy_once(
    agy_bin: str,
    prompt: str,
    cwd: Path,
    model: str | None,
    effort: str | None,
    timeout_s: int,
) -> dict:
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
    if os.environ.get("GEMINI_API_KEY"):
        cmd.extend(["--settings", json.dumps({"modelProvider": "gemini"})])
    if model:
        cmd.extend(["--model", model])
    if effort:
        cmd.extend(["--effort", effort])

    t0 = time.perf_counter()
    proc = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, timeout=timeout_s + 30)
    wall_s = time.perf_counter() - t0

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
            if stype not in ("user_input", "planner_response", "thought", "error_message"):
                tinfo = su.get("tool_info", {}) or {}
                out = tinfo.get("output", "")
                out_b = len(out.encode("utf-8")) if isinstance(out, str) else len(json.dumps(out).encode("utf-8"))
                seen_steps[idx] = {
                    "step_index": idx,
                    "step_type": stype,
                    "state": su.get("state"),
                    "name": su.get("tool_name") or tinfo.get("name") or stype,
                    "duration_s": su.get("duration_seconds"),
                    "output_bytes": out_b,
                }
        elif etype == "result":
            result_payload = ev.get("result", {})

    tool_calls = list(seen_steps.values())
    tool_output_bytes = sum(t["output_bytes"] for t in tool_calls)
    by_tool: dict[str, int] = {}
    for t in tool_calls:
        by_tool[t["name"]] = by_tool.get(t["name"], 0) + 1

    usage = (result_payload or {}).get("usage", {})
    return {
        "exit_code": proc.returncode,
        "wall_seconds": round(wall_s, 2),
        "status": (result_payload or {}).get("status", "ERROR"),
        "error": (result_payload or {}).get("error") or (proc.stderr.strip() if proc.returncode != 0 else None),
        "conversation_id": (result_payload or {}).get("conversation_id"),
        "duration_seconds": round((result_payload or {}).get("duration_seconds") or wall_s, 2),
        "num_turns": (result_payload or {}).get("num_turns"),
        "usage": usage,
        "tool_call_count": len(tool_calls),
        "tools_by_name": by_tool,
        "tool_output_bytes": tool_output_bytes,
        "response": (result_payload or {}).get("response", ""),
    }


def apply_mvcc_synthetic_edit(repo: Path, rel_path: str) -> str:
    """
    Simulate a realistic colleague edit to pydantic/fields.py:
      1. Insert a 24-line comment/header block near the top (shifting ~1,900 lines below).
      2. Add a realistic guard comment + sentinel check inside `FieldInfo.get_default`.
    Returns original file text for exact restoration.
    """
    target = repo / rel_path
    original = target.read_text(encoding="utf-8")

    shift_block = "\n".join(
        [
            "# --- synthetic shift block (simulating top-of-file imports/types added by colleague) ---",
            *[f"# shift_padding_line_{i:02d} = True" for i in range(1, 22)],
            "# --- end synthetic shift block ---",
            "",
        ]
    )
    lines = original.splitlines(keepends=True)
    # Insert shift block after module docstring / early imports (around line 55)
    insert_at = min(55, len(lines))
    modified_lines = lines[:insert_at] + [shift_block] + lines[insert_at:]
    modified = "".join(modified_lines)

    needle = "return _fields.resolve_default_value("
    replacement = (
        "# CODEMESH_SENTINEL_CHECK: guard against passing validated_data when call_default_factory=False\n"
        "        if validated_data is not None and not call_default_factory:\n"
        "            raise ValueError('validated_data requires call_default_factory=True')\n"
        "        return _fields.resolve_default_value("
    )
    if needle not in modified:
        raise RuntimeError(f"Needle not found in {rel_path}")
    modified = modified.replace(needle, replacement, 1)
    target.write_text(modified, encoding="utf-8")
    return original


def run_suite_task(
    agy_bin: str,
    repo: Path,
    task: dict,
    model: str | None,
    effort: str | None,
    timeout_s: int,
    sleep_s: int,
    repeats: int,
) -> list[dict]:
    results = []
    base_tx = None
    original_content = None
    target_rel = task.get("target_file")

    try:
        if task["kind"] == "mvcc_resume":
            # Ensure clean baseline index at base_tx
            base_tx = codemesh_sync(repo)
            original_content = apply_mvcc_synthetic_edit(repo, target_rel)
            new_tx = codemesh_sync(repo)
            print(f"MVCC edit synced: tx:{base_tx} -> tx:{new_tx}", file=sys.stderr)
            prompt_baseline = task["prompt_template"].format(base_tx_hint="HEAD")
            prompt_codemesh = task["prompt_template"].format(base_tx_hint=f"HEAD / tx:{base_tx}")
        else:
            if not (repo / ".codemesh" / "codemesh.db").exists():
                codemesh_sync(repo)
            prompt_baseline = task["prompt"]
            prompt_codemesh = task["prompt"]

        for rep in range(1, repeats + 1):
            for arm in ("baseline", "codemesh"):
                print(f"Running {task['id']} [rep {rep}, {arm}]...", file=sys.stderr)
                raw_prompt = prompt_baseline if arm == "baseline" else prompt_codemesh
                full_prompt = build_arm_prompt(raw_prompt, arm, repo, base_tx=base_tx if arm == "codemesh" else None)
                res = run_agy_once(agy_bin, full_prompt, repo, model, effort, timeout_s)
                resp_lower = res["response"].lower()
                facts_hit = sum(1 for kw in task["must_include"] if kw.lower() in resp_lower)
                results.append(
                    {
                        "task_id": task["id"],
                        "kind": task["kind"],
                        "repeat": rep,
                        "arm": arm,
                        "facts_hit": f"{facts_hit}/{len(task['must_include'])}",
                        **res,
                    }
                )
                if sleep_s > 0:
                    time.sleep(sleep_s)
    finally:
        if original_content is not None and target_rel:
            (repo / target_rel).write_text(original_content, encoding="utf-8")
            codemesh_sync(repo)
            print(f"Reverted {target_rel} and re-synced index.", file=sys.stderr)

    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Live Antigravity CLI (agy) A/B evaluation for Codemesh v2")
    parser.add_argument("--repo", required=True, help="Path to target git repository")
    parser.add_argument("--suite", choices=list(SUITES.keys()), default="pydantic")
    parser.add_argument("--model", default=None, help="agy model slug (e.g. gemini-3.6-flash-medium)")
    parser.add_argument("--effort", default=None, help="Reasoning effort (low|medium|high)")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--sleep", type=int, default=4, help="Seconds to pause between runs (rate-limit safety)")
    parser.add_argument("--agy-bin", default=None, help="Explicit path to agy binary (defaults to PATH or ~/.local/bin/agy)")
    parser.add_argument("--out", default=None, help="Optional JSON report path")
    args = parser.parse_args()

    agy_bin = resolve_agy_bin(args.agy_bin)
    if not agy_bin:
        sys.stderr.write("error: `agy` CLI not found on PATH or ~/.local/bin/agy. Install and authenticate `agy` first.\n")
        sys.exit(2)

    repo = Path(args.repo).resolve()
    runs = []
    for task in SUITES[args.suite]:
        runs.extend(
            run_suite_task(
                agy_bin=agy_bin,
                repo=repo,
                task=task,
                model=args.model,
                effort=args.effort,
                timeout_s=args.timeout,
                sleep_s=args.sleep,
                repeats=args.repeats,
            )
        )

    def agg(arm_name: str) -> dict:
        subset = [r for r in runs if r["arm"] == arm_name and r["status"] == "SUCCESS"]
        return {
            "completed": f"{len(subset)}/{len([r for r in runs if r['arm'] == arm_name])}",
            "tool_calls": sum(r["tool_call_count"] for r in subset),
            "tool_output_bytes": sum(r["tool_output_bytes"] for r in subset),
            "input_tokens": sum(r["usage"].get("input_tokens", 0) for r in subset),
            "output_tokens": sum(r["usage"].get("output_tokens", 0) for r in subset),
            "thinking_tokens": sum(r["usage"].get("thinking_tokens", 0) for r in subset),
            "cache_read_tokens": sum(r["usage"].get("cache_read_tokens", 0) for r in subset),
            "total_tokens": sum(r["usage"].get("total_tokens", 0) for r in subset),
            "duration_seconds": round(sum(r.get("duration_seconds") or r["wall_seconds"] for r in subset), 2),
        }

    report = {
        "repo": str(repo),
        "suite": args.suite,
        "model": args.model,
        "effort": args.effort,
        "summary": {
            "baseline": agg("baseline"),
            "codemesh": agg("codemesh"),
        },
        "runs": runs,
    }

    if args.out:
        Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
