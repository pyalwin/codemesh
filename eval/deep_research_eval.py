#!/usr/bin/env python3
"""
High-Level Deep-Research Quality & Cost Evaluation (2x2 Matrix):
  Low Model (`haiku`) vs High Model (`opus`) x Native vs Codemesh v2.2 (CLI + Read Hook)

Target repository: Pydantic v2 (3,447 files, 24,018 symbols).
Zero internal file paths or internal symbol names are given in the prompt.

Grades BOTH quality and efficiency objectively:
  1. 20-point verified architectural fact rubric across 6 cross-cutting questions
  2. Programmatic disk-level citation verification (file exists, line in bounds,
     context-grounded identifier match within +/-5 lines) to detect hallucinations
  3. Exact provider-billed USD cost, input/cache_creation/cache_read/output tokens,
     LLM turns, tool calls, and wall-clock time.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CODEMESH_CLI = REPO_ROOT / "dist" / "cli.js"
PYDANTIC_SRC = Path("/tmp/codemesh-oss-bench/pydantic")

DEEP_RESEARCH_PROMPT = """You are writing an architectural deep-dive for senior engineers on Pydantic v2's Field Lifecycle, Model Construction, and Validation Pipeline (strictly Pydantic v2 — exclude `pydantic/v1`).

Do not guess or rely on memory — verify every single claim against this checkout and cite exact relative `file:line` coordinates (e.g. `pydantic/main.py:752`) for each mechanism.

Answer all 6 architectural questions thoroughly and concisely (aim for 700-1,200 words total):

1. **Model class creation pipeline**: From the moment a `BaseModel` subclass is defined, trace the metaclass entry point through field collection, namespace inspection, core schema generation, and validator/serializer creation — naming exact internal modules/functions and where `__pydantic_validator__` and `__pydantic_complete__` are assigned.
2. **Forward-ref / deferred schema building**: What happens when a model references an undefined type at class creation time? Trace the exception caught, how incomplete models are flagged, which mock/placeholder object guards runtime calls prior to completion, and how `model_rebuild` resolves it.
3. **Field defaults & `default_factory`**: Trace BOTH validation-time and `model_construct`-time default handling, including EVERY place in v2 where mutually exclusive `default` + `default_factory` raises `TypeError`, how Pydantic inspects a `default_factory` callable to detect whether it accepts a `validated_data` dict (down to the signature-inspection helper), and how mutable defaults are copied.
4. **`model_validate` vs `model_validate_json` vs `model_construct`**: Compare all three entry points on `BaseModel`, including the exact `by_alias`/`by_name` validation guard condition and error code, and how `model_construct` bypasses validation while populating `__pydantic_fields_set__` and `__pydantic_extra__`.
5. **Config inheritance & merging**: How are parent `BaseModel` configs, `model_config`, and class keyword arguments (`class M(BaseModel, frozen=True)`) merged, and how are deprecated v1 `class Config` definitions handled (including conflicts when both are defined)?
6. **Computed fields & field decorators**: Where are `@field_validator`, `@model_validator`, and `@computed_field` collected from a class namespace, what container stores them, and how do they get wired into the generated core schema?
"""

# 20 objective, disk-verified architectural facts across 10 internal files
RUBRIC = [
    ("q1_metaclass", "ModelMetaclass.__new__", ["ModelMetaclass", "__new__", "_model_construction.py"]),
    ("q1_collect_fields", "collect_model_fields in _fields.py", ["collect_model_fields", "_fields.py"]),
    ("q1_complete_model", "complete_model_class in _model_construction.py", ["complete_model_class"]),
    ("q1_gen_schema", "GenerateSchema in _generate_schema.py", ["GenerateSchema", "_generate_schema.py"]),
    ("q1_assign_val_complete", "Assigns __pydantic_validator__ and __pydantic_complete__", ["__pydantic_validator__", "__pydantic_complete__"]),
    ("q2_undef_exc", "Catches PydanticUndefinedAnnotation / NameError", ["PydanticUndefinedAnnotation"]),
    ("q2_mock_val_ser", "Uses MockValSer placeholder", ["MockValSer", "_mock_val_ser.py"]),
    ("q2_set_mocks", "Calls set_model_mocks on incomplete model", ["set_model_mocks"]),
    ("q2_model_rebuild", "BaseModel.model_rebuild re-runs completion", ["model_rebuild", "pydantic/main.py"]),
    ("q3_both_reject_places", "Both FieldInfo.__init__ AND PrivateAttr reject default+default_factory", ["FieldInfo", "PrivateAttr", "cannot specify both"]),
    ("q3_resolve_default", "resolve_default_value in _fields.py", ["resolve_default_value"]),
    ("q3_takes_validated", "takes_validated_data_argument helper", ["takes_validated_data_argument"]),
    ("q3_sig_helper", "Signature helper (signature_no_eval or can_be_positional)", ["signature_no_eval|can_be_positional"]),
    ("q3_smart_deepcopy", "smart_deepcopy in _utils.py for mutable defaults", ["smart_deepcopy"]),
    ("q4_exact_guard", "Exact guard `by_alias is False and by_name is not True` + error code", ["validate-by-alias-and-name-false", "not True|is not True"]),
    ("q4_val_delegates", "Delegates to validate_python / validate_json", ["validate_python", "validate_json"]),
    ("q4_construct_fields", "model_construct populates __pydantic_fields_set__ and __pydantic_extra__", ["__pydantic_fields_set__", "__pydantic_extra__"]),
    ("q5_config_wrapper", "ConfigWrapper.for_model merges bases/model_config/kwargs", ["ConfigWrapper", "for_model", "_config.py"]),
    ("q5_v1_config", "Handles v1 class Config deprecation / conflict error", ["config-both|PydanticDeprecatedSince20|Config"]),
    ("q6_decorators_build", "DecoratorInfos.build collects validators & computed_fields into core schema", ["DecoratorInfos", "_decorators.py", "computed_fields"]),
]


def grade_facts(text: str) -> dict:
    low = text.lower()
    passed = []
    missed = []
    for fid, desc, reqs in RUBRIC:
        ok = True
        for req in reqs:
            if "|" in req:
                if not any(alt.lower() in low for alt in req.split("|")):
                    ok = False
                    break
            else:
                if req.lower() not in low:
                    ok = False
                    break
        if ok:
            passed.append(fid)
        else:
            missed.append(fid)
    return {
        "score": len(passed),
        "max_score": len(RUBRIC),
        "pct": round(100.0 * len(passed) / len(RUBRIC), 1),
        "missed": missed,
    }


def verify_citations(text: str, repo_root: Path) -> dict:
    """
    Extract every `pydantic/...py:L?<num>` citation from the answer and verify on disk:
      1. file exists
      2. line number is in bounds
      3. at least one backticked/CamelCase/snake_case identifier from the citing line
         appears within +/-5 lines of the cited line in that file.
    """
    file_cache: dict[str, list[str] | None] = {}
    pat = re.compile(r"(pydantic/[A-Za-z0-9_./-]+\.py):L?(\d+)(?:-L?\d+)?")

    total = 0
    file_exists = 0
    in_bounds = 0
    grounded = 0
    broken_samples: list[str] = []

    for line in text.splitlines():
        # Extract candidate identifiers from this line of the report
        ids = set(re.findall(r"`([A-Za-z_][A-Za-z0-9_.]*)`", line))
        tokens: set[str] = set()
        for ident in ids:
            for part in ident.split("."):
                if len(part) >= 3 and part not in ("self", "cls", "True", "False", "None", "pydantic"):
                    tokens.add(part)

        for m in pat.finditer(line):
            rel = m.group(1)
            ln = int(m.group(2))
            total += 1
            if rel not in file_cache:
                p = repo_root / rel
                file_cache[rel] = p.read_text(encoding="utf-8", errors="ignore").splitlines() if p.is_file() else None
            lines = file_cache[rel]
            if lines is None:
                broken_samples.append(f"MISSING_FILE {rel}:{ln}")
                continue
            file_exists += 1
            if ln < 1 or ln > len(lines):
                broken_samples.append(f"OOB_LINE {rel}:{ln} (max {len(lines)})")
                continue
            in_bounds += 1

            win = "\n".join(lines[max(0, ln - 6) : min(len(lines), ln + 5)])
            if not tokens:
                # No specific identifier on this line; check cited line is non-empty code/doc
                if lines[ln - 1].strip():
                    grounded += 1
                else:
                    broken_samples.append(f"BLANK_LINE {rel}:{ln}")
            elif any(tok in win for tok in tokens):
                grounded += 1
            else:
                broken_samples.append(f"UNGROUNDED {rel}:{ln} (expected one of {sorted(tokens)[:4]})")

    return {
        "total_citations": total,
        "file_exists": file_exists,
        "in_bounds": in_bounds,
        "grounded": grounded,
        "grounded_pct": round(100.0 * grounded / total, 1) if total > 0 else 0.0,
        "unverified_count": total - grounded,
        "broken_samples": broken_samples[:8],
    }


def warmup(model: str) -> None:
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    subprocess.run(
        [
            claude_bin, "-p", "OK", "--model", model, "--output-format", "json",
            "--no-session-persistence", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
            "--permission-mode", "bypassPermissions",
        ],
        cwd=str(REPO_ROOT), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60,
    )


def run_one(model: str, arm: str, timeout_s: int) -> dict:
    claude_bin = shutil.which("claude") or str(Path.home() / ".local" / "bin" / "claude")
    # Ensure index exists on pydantic source (read-only task, no edits allowed)
    if arm == "codemesh" and not (PYDANTIC_SRC / ".codemesh" / "codemesh.db").exists():
        subprocess.run(
            ["node", str(CODEMESH_CLI), "index"],
            cwd=str(PYDANTIC_SRC),
            env={**os.environ, "CODEMESH_PROJECT_ROOT": str(PYDANTIC_SRC)},
            check=True,
            stdout=subprocess.DEVNULL,
        )

    prompt = DEEP_RESEARCH_PROMPT
    settings = None
    if arm == "codemesh":
        prompt = (
            f"Note: This 3,447-file repository has a pre-built Codemesh v2.2 navigation index. "
            f"Use `CODEMESH_PROJECT_ROOT={PYDANTIC_SRC} node {CODEMESH_CLI}` via Bash to orient quickly and "
            f"locate exact spans & call graphs (`atlas pydantic`, `locate -q \"...\" -q \"...\" --path pydantic`, "
            f"`outline <file>`, `graph <path:Symbol> --direction both --depth 2`), then inspect exact line ranges "
            f"with native `Read` or shell. A transparent Read-ledger hook is also enabled.\n\n{DEEP_RESEARCH_PROMPT}"
        )
        cmd_str = f"node {CODEMESH_CLI} hook"
        settings = {
            "hooks": {
                "PreToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": cmd_str}]}],
                "PostToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": cmd_str}]}],
                "PreCompact": [{"matcher": "*", "hooks": [{"type": "command", "command": cmd_str}]}],
            }
        }
    else:
        prompt = (
            "Use your native file search/read/shell tools (Grep, Glob, Read, Bash with rg/sed). "
            "Do NOT use codemesh.\n\n" + DEEP_RESEARCH_PROMPT
        )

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
        '{"mcpServers":{}}',
        "--permission-mode",
        "bypassPermissions",
        "--model",
        model,
    ]
    if settings:
        cmd.extend(["--settings", json.dumps(settings)])

    print(f"[deep-research] model={model} arm={arm}...", file=sys.stderr, flush=True)
    t0 = time.perf_counter()
    proc = subprocess.run(
        cmd,
        cwd=str(PYDANTIC_SRC),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout_s,
    )
    wall_s = round(time.perf_counter() - t0, 2)

    tools: dict[str, int] = {}
    tool_bytes = 0
    cm_cli_calls = 0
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
        t = ev.get("type")
        if t == "assistant":
            for blk in (ev.get("message", {}).get("content") or []):
                if isinstance(blk, dict) and blk.get("type") == "tool_use":
                    n = blk.get("name", "unknown")
                    tools[n] = tools.get(n, 0) + 1
                    if n == "Bash":
                        c_arg = str((blk.get("input") or {}).get("command", ""))
                        if "dist/cli.js" in c_arg or "codemesh " in c_arg:
                            cm_cli_calls += 1
        elif t == "user":
            for blk in (ev.get("message", {}).get("content") or []):
                if isinstance(blk, dict) and blk.get("type") == "tool_result":
                    c = blk.get("content", "")
                    sc = c if isinstance(c, str) else json.dumps(c)
                    if "[codemesh mvcc" in sc:
                        hook_intercepts += 1
                    tool_bytes += len(sc.encode("utf-8"))
        elif t == "result":
            res_ev = ev

    u = (res_ev or {}).get("usage", {})
    in_raw = int(u.get("input_tokens", 0))
    cc = int(u.get("cache_creation_input_tokens", 0))
    cr = int(u.get("cache_read_input_tokens", 0))
    out_tok = int(u.get("output_tokens", 0))
    resp = (res_ev or {}).get("result", "")

    facts = grade_facts(resp)
    cites = verify_citations(resp, PYDANTIC_SRC)
    cost = round(float((res_ev or {}).get("total_cost_usd") or 0.0), 5)
    sec = round(((res_ev or {}).get("duration_ms") or wall_s * 1000) / 1000.0, 2)
    turns = int((res_ev or {}).get("num_turns") or 0)

    print(
        f"  -> {('OK' if (res_ev and not res_ev.get('is_error')) else 'ERR')} "
        f"facts={facts['score']}/{facts['max_score']} ({facts['pct']}%) "
        f"cites={cites['grounded']}/{cites['total_citations']} ({cites['grounded_pct']}%) "
        f"time={sec}s turns={turns} calls={sum(tools.values())} (cm={cm_cli_calls} hooks={hook_intercepts}) "
        f"in={in_raw+cc+cr:,} cc={cc:,} out={out_tok:,} ${cost:.4f}",
        file=sys.stderr,
        flush=True,
    )

    return {
        "model": model,
        "arm": arm,
        "status": "SUCCESS" if (res_ev and not res_ev.get("is_error")) else "ERROR",
        "seconds": sec,
        "num_turns": turns,
        "calls": sum(tools.values()),
        "tools": tools,
        "codemesh_cli_calls": cm_cli_calls,
        "hook_intercepts": hook_intercepts,
        "tool_bytes": tool_bytes,
        "input_tokens": in_raw + cc + cr,
        "cached_tokens": cr,
        "cache_creation_tokens": cc,
        "raw_input_tokens": in_raw,
        "uncached_tokens": in_raw + cc,
        "output_tokens": out_tok,
        "cost_usd": cost,
        "facts": facts,
        "citations": cites,
        "word_count": len(resp.split()),
        "response": resp,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="2x2 Deep-Research Quality & Cost Eval (Low vs High x Native vs Codemesh)")
    parser.add_argument("--low-model", default="haiku")
    parser.add_argument("--high-model", default="opus")
    parser.add_argument("--timeout", type=int, default=360)
    parser.add_argument("--out", default="/tmp/deep_research_2x2.json")
    args = parser.parse_args()

    # Warm up both model tiers first so cold system-prompt bias is minimized
    warmup(args.low_model)
    warmup(args.high_model)

    # Alternate order across tiers: low runs native->codemesh, high runs codemesh->native
    runs = [
        run_one(args.low_model, "native", args.timeout),
        run_one(args.low_model, "codemesh", args.timeout),
        run_one(args.high_model, "codemesh", args.timeout),
        run_one(args.high_model, "native", args.timeout),
    ]

    Path(args.out).write_text(json.dumps({"runs": runs}, indent=2), encoding="utf-8")
    summary = [
        {
            "model": r["model"],
            "arm": r["arm"],
            "facts": f"{r['facts']['score']}/{r['facts']['max_score']} ({r['facts']['pct']}%)",
            "missed": r["facts"]["missed"],
            "citations": f"{r['citations']['grounded']}/{r['citations']['total_citations']} ({r['citations']['grounded_pct']}%)",
            "unverified_cites": r["citations"]["unverified_count"],
            "seconds": r["seconds"],
            "turns": r["num_turns"],
            "calls": r["calls"],
            "input_tokens": r["input_tokens"],
            "cc_tokens": r["cache_creation_tokens"],
            "output_tokens": r["output_tokens"],
            "cost_usd": r["cost_usd"],
        }
        for r in runs
    ]
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
