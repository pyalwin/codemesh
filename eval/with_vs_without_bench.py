#!/usr/bin/env python3
"""
Deterministic Payload Micro-Benchmark: Naive File-Read vs Codemesh Surgical Slices
across 4 real open-source repositories (Pydantic, Hono, Gin, Ripgrep).

NOTE: This is a deterministic micro-benchmark of individual tool payloads (not a live
LLM session bill). Real shell-native agents (Codex, Antigravity, Claude Code) already
use `rg`, `nl | sed -n`, and `git diff` for bounded reads, and real token totals depend
heavily on turn count and cached prompt-prefix replay. For live agent token accounting,
use `eval/agy_ab_eval.py` or paired Codex CLI traces.
"""

import json
import os
import subprocess
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI = ["node", str(REPO_ROOT / "dist" / "cli.js")]
BENCH_ROOT = Path("/tmp/codemesh-oss-bench")

S_NATIVE = 3200
S_CODEMESH = 4800


def cumulative_input_bytes(schema_bytes: int, observations: list[int]) -> int:
    """Total bytes fed to the LLM across T turns + final synthesis turn."""
    total = 0
    running = schema_bytes
    for obs in observations:
        total += running  # decision turn before receiving obs
        running += obs
    total += running  # final answer/edit turn after last observation
    return total


def run_cli(args: list[str], cwd: Path) -> str:
    return subprocess.run(
        CLI + args,
        cwd=str(cwd),
        env={**os.environ, "CODEMESH_PROJECT_ROOT": str(cwd)},
        capture_output=True,
        text=True,
        check=True,
    ).stdout


def run_rg(pattern: str, cwd: Path) -> str:
    proc = subprocess.run(
        ["rg", "-n", "--fixed-strings", "--glob=!.git", "--glob=!.codemesh", "--", pattern, "."],
        cwd=str(cwd),
        capture_output=True,
        text=True,
    )
    return proc.stdout


def list_files_glob(cwd: Path, scope: str) -> str:
    target = cwd if scope == "." else cwd / scope
    files = sorted(
        str(p.relative_to(cwd))
        for p in target.rglob("*")
        if p.is_file() and ".git" not in p.parts and ".codemesh" not in p.parts
    )
    return "\n".join(files[:200])


def slice_lines(path: Path, start: int, end: int) -> bytes:
    lines = path.read_text("utf-8").splitlines()
    return "\n".join(lines[max(0, start - 1) : end]).encode("utf-8")


WORKLOADS = [
    {
        "repo": "pydantic",
        "scope": "pydantic",
        "hub_file": "pydantic/fields.py",
        "hub_symbol": "FieldInfo.get_default",
        "rg_symbol": "get_default",
        "error_literal": "cannot specify both default and default_factory",
        "edit_needle": "return _fields.resolve_default_value(",
        "edit_comment": "# mvcc bench",
    },
    {
        "repo": "hono",
        "scope": "src",
        "hub_file": "src/context.ts",
        "hub_symbol": "Context.json",
        "rg_symbol": "newResponse",
        "error_literal": "Context is not finalized",
        "edit_needle": "return this.newResponse(",
        "edit_comment": "// mvcc bench",
    },
    {
        "repo": "gin",
        "scope": ".",
        "hub_file": "context.go",
        "hub_symbol": "Context.JSON",
        "rg_symbol": "MustGet",
        "error_literal": "err is nil",
        "edit_needle": 'panic("err is nil")',
        "edit_comment": "// mvcc bench",
    },
    {
        "repo": "ripgrep",
        "scope": "crates",
        "hub_file": "crates/globset/src/glob.rs",
        "hub_symbol": "GlobBuilder.build",
        "rg_symbol": "TooManyNestedAlternates",
        "error_literal": "TooManyNestedAlternates",
        "edit_needle": "return Err(self.error(ErrorKind::TooManyNestedAlternates));",
        "edit_comment": "// mvcc bench",
    },
]


def bench_workload(w: dict) -> dict:
    root = BENCH_ROOT / w["repo"]
    hub_path = root / w["hub_file"]
    hub_text = hub_path.read_text("utf-8")
    hub_bytes = len(hub_text.encode("utf-8"))

    # ── Workflow 1: Cold Repo Onboarding + Symbol Investigation + Caller Check ──
    # Without Codemesh: Glob -> rg symbol -> Read whole hub file -> Read top caller file
    glob_out = list_files_glob(root, w["scope"]).encode("utf-8")
    rg_sym_out = run_rg(w["rg_symbol"], root).encode("utf-8")

    # Identify real top caller file from Codemesh locate references so both arms inspect the exact same caller
    loc_json = json.loads(run_cli(["locate", w["hub_symbol"], "--path", w["hub_file"], "--json"], root))
    exact_defs = [d for d in loc_json["definitions"] if d["name"] == w["hub_symbol"]] or loc_json["definitions"]
    target_def = max(exact_defs, key=lambda d: d["lineEnd"] - d["lineStart"])

    refs_json = json.loads(run_cli(["locate", w["rg_symbol"], "--json"], root))
    caller_ref = next(
        (r for r in refs_json["references"] if r["path"] != w["hub_file"] and r.get("enclosingSymbol")),
        None,
    )
    caller_full_bytes = (root / caller_ref["path"]).stat().st_size if caller_ref else 0
    caller_slice_bytes = (
        len(
            slice_lines(
                root / caller_ref["path"],
                caller_ref["enclosingSymbol"]["lineStart"],
                caller_ref["enclosingSymbol"]["lineEnd"],
            )
        )
        if caller_ref
        else 0
    )

    native_w1_obs = [len(glob_out), len(rg_sym_out), hub_bytes] + ([caller_full_bytes] if caller_full_bytes else [])

    # With Codemesh: atlas -> locate (gives exact spans + enclosing callers) -> surgical native Read(target + caller)
    atlas_args = ["atlas"] if w["scope"] == "." else ["atlas", w["scope"]]
    cm_atlas_b = len(run_cli(atlas_args, root).encode("utf-8"))
    cm_locate_b = len(run_cli(["locate", w["rg_symbol"]], root).encode("utf-8"))
    target_slice_b = len(slice_lines(hub_path, target_def["lineStart"], target_def["lineEnd"]))
    # Native Read of exact target method + exact caller method (can be parallel in 1 turn, count combined bytes)
    cm_w1_obs = [cm_atlas_b, cm_locate_b, target_slice_b + caller_slice_bytes]

    # ── Workflow 2: Error-String Debugging ──
    # Without Codemesh: rg error_literal -> Read enclosing file (whole file)
    rg_err_out = run_rg(w["error_literal"], root)
    err_first_file = rg_err_out.splitlines()[0].split(":")[0].lstrip("./")
    err_file_bytes = (root / err_first_file).stat().st_size
    native_w2_obs = [len(rg_err_out.encode("utf-8")), err_file_bytes]

    # With Codemesh: locate error_literal (returns enclosing method Lstart-Lend) -> surgical native Read(method)
    cm_err_text = run_cli(["locate", w["error_literal"]], root)
    cm_err_json = json.loads(run_cli(["locate", w["error_literal"], "--json"], root))
    err_ref = cm_err_json["references"][0]
    err_owner = err_ref["enclosingSymbol"]
    err_slice_b = (
        len(slice_lines(root / err_ref["path"], err_owner["lineStart"], err_owner["lineEnd"]))
        if err_owner
        else min(err_file_bytes, 4000)
    )
    cm_w2_obs = [len(cm_err_text.encode("utf-8")), err_slice_b]

    # ── Workflow 3: Post-Edit / Cross-Session Continuation (MVCC Delta) ──
    tx_before = json.loads(run_cli(["tx", "status", "--json"], root))["headTx"]
    try:
        shift_header = "\n".join([f"{w['edit_comment']} {i}" for i in range(1, 6)]) + "\n"
        edited = shift_header + hub_text.replace(w["edit_needle"], f"{w['edit_needle']} {w['edit_comment']}", 1)
        hub_path.write_text(edited, "utf-8")
        os.utime(hub_path, (time.time() + 5, time.time() + 5))

        diff_text = run_cli(["tx", "diff", "--since-tx", str(tx_before)], root)
        diff_json = json.loads(run_cli(["tx", "diff", "--since-tx", str(tx_before), "--json"], root))
        mod_syms = [s for s in diff_json["symbols"] if s["status"] == "modified"]
        # Re-read ONLY the smallest modified function/method (not an enclosing 1000L class)
        mod_slice_b = 0
        if mod_syms:
            smallest = min(mod_syms, key=lambda s: s["newSpan"][1] - s["newSpan"][0])
            mod_slice_b = len(slice_lines(hub_path, smallest["newSpan"][0], smallest["newSpan"][1]))

        # Without Codemesh: fresh session must re-read hub file to recover current lines & context
        native_w3_obs = [len(edited.encode("utf-8"))]
        # With Codemesh: tx diff (shows modified span, skips 50-154 MOVED symbols) + Read only modified method
        cm_w3_obs = [len(diff_text.encode("utf-8")), mod_slice_b]
    finally:
        hub_path.write_text(hub_text, "utf-8")
        os.utime(hub_path, (time.time() + 10, time.time() + 10))
        run_cli(["sync", "--json"], root)

    def summarize(native_obs: list[int], cm_obs: list[int]) -> dict:
        n_obs = sum(native_obs)
        c_obs = sum(cm_obs)
        n_cum = cumulative_input_bytes(S_NATIVE, native_obs)
        c_cum = cumulative_input_bytes(S_CODEMESH, cm_obs)
        return {
            "without_turns": len(native_obs),
            "with_turns": len(cm_obs),
            "without_obs_bytes": n_obs,
            "with_obs_bytes": c_obs,
            "obs_saved_pct": round((1 - c_obs / n_obs) * 100, 1) if n_obs else 0.0,
            "without_cum_tokens_est": round(n_cum / 4),
            "with_cum_tokens_est": round(c_cum / 4),
            "cum_tokens_saved_pct": round((1 - c_cum / n_cum) * 100, 1) if n_cum else 0.0,
        }

    return {
        "repo": w["repo"],
        "w1_cold_investigate": summarize(native_w1_obs, cm_w1_obs),
        "w2_error_debug": summarize(native_w2_obs, cm_w2_obs),
        "w3_post_edit_resume": summarize(native_w3_obs, cm_w3_obs),
    }


def main() -> None:
    results = [bench_workload(w) for w in WORKLOADS]
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
