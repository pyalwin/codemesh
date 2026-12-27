#!/usr/bin/env python3
"""
Multi-Repo Open-Source Benchmark for Codemesh v2 (CAS + MVCC Navigation Index).

Runs against real shallow-cloned repositories under /tmp/codemesh-oss-bench:
  - pydantic/pydantic   (Python + Rust core)
  - honojs/hono         (TypeScript / TSX)
  - gin-gonic/gin       (Go)
  - BurntSushi/ripgrep  (Rust)

Measures exact, non-synthetic metrics:
  1. Initial index speed, DB size (MB), and typed graph edge breakdown
  2. Zero-change stat sync latency, warm atlas latency, byte-identical determinism
  3. Large-file surgical navigation: outline + target method slice vs whole-file Read
  4. Raw `rg` bytes vs `codemesh locate` structured definitions+references bytes
  5. Live edit MVCC commit latency, MODIFIED vs MOVED diff bytes vs re-read, and CAS hit on revert
  6. 16-query Retrieval Recall@5 (exact, leaf, concept FTS, span-projected body literal)
"""

import json
import os
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI = ["node", str(REPO_ROOT / "dist" / "cli.js")]
BENCH_ROOT = Path("/tmp/codemesh-oss-bench")


def run_cli(args: list[str], cwd: Path) -> tuple[str, float]:
    t0 = time.perf_counter()
    proc = subprocess.run(
        CLI + args,
        cwd=str(cwd),
        env={**os.environ, "CODEMESH_PROJECT_ROOT": str(cwd)},
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip(), (time.perf_counter() - t0) * 1000.0


def run_rg_bytes(pattern: str, cwd: Path) -> tuple[int, int]:
    proc = subprocess.run(
        ["rg", "-n", "--fixed-strings", "--glob=!.git", "--glob=!.codemesh", "--", pattern, "."],
        cwd=str(cwd),
        capture_output=True,
        text=True,
    )
    if proc.returncode not in (0, 1):
        return 0, 0
    lines = [l for l in proc.stdout.splitlines() if l]
    return len(lines), len(proc.stdout.encode("utf-8"))


TARGETS = [
    {
        "name": "pydantic",
        "lang": "Python",
        "atlas_scope": "pydantic",
        "hub_file": "pydantic/fields.py",
        "hub_symbol": "FieldInfo.get_default",
        "edit_needle": "return self._attributes_set",
        "edit_comment": "# codemesh mvcc benchmark shift",
        "rg_symbol": "get_default",
        "queries": [
            ("exact", "FieldInfo.get_default", "pydantic/fields.py"),
            ("leaf", "model_validate_json", "pydantic/main.py"),
            ("concept", "alias generator", "pydantic/aliases.py"),
            ("body_literal", "cannot specify both default and default_factory", "pydantic/fields.py"),
        ],
    },
    {
        "name": "hono",
        "lang": "TypeScript",
        "atlas_scope": "src",
        "hub_file": "src/context.ts",
        "hub_symbol": "Context.json",
        "edit_needle": "return this.newResponse(",
        "edit_comment": "// codemesh mvcc benchmark shift",
        "rg_symbol": "newResponse",
        "queries": [
            ("exact", "HonoBase.fetch", "src/hono-base.ts"),
            ("leaf", "newResponse", "src/context.ts"),
            ("concept", "router match", "src/router"),
            ("body_literal", "Context is not finalized", "src/hono-base.ts"),
        ],
    },
    {
        "name": "gin",
        "lang": "Go",
        "atlas_scope": ".",
        "hub_file": "context.go",
        "hub_symbol": "Context.JSON",
        "edit_needle": 'panic("err is nil")',
        "edit_comment": "// codemesh mvcc benchmark shift",
        "rg_symbol": "MustGet",
        "queries": [
            ("exact", "Context.JSON", "context.go"),
            ("leaf", "ServeHTTP", "gin.go"),
            ("concept", "radix tree route", "tree.go"),
            ("body_literal", "err is nil", "context.go"),
        ],
    },
    {
        "name": "ripgrep",
        "lang": "Rust",
        "atlas_scope": "crates",
        "hub_file": "crates/globset/src/glob.rs",
        "hub_symbol": "GlobBuilder.build",
        "edit_needle": "return Err(self.error(ErrorKind::TooManyNestedAlternates));",
        "edit_comment": "// codemesh mvcc benchmark shift",
        "rg_symbol": "TooManyNestedAlternates",
        "queries": [
            ("exact", "GlobBuilder.build", "crates/globset/src/glob.rs"),
            ("leaf", "search_path", "crates/searcher/src/searcher/mod.rs"),
            ("concept", "parallel walk ignore", "crates/ignore/src/walk.rs"),
            ("body_literal", "TooManyNestedAlternates", "crates/globset/src/glob.rs"),
        ],
    },
]


def bench_repo(cfg: dict) -> dict:
    root = BENCH_ROOT / cfg["name"]
    assert root.exists(), f"Missing repo: {root}"

    # Start fresh DB for honest timing & size measurement
    cm_dir = root / ".codemesh"
    if cm_dir.exists():
        shutil.rmtree(cm_dir)

    commit = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"], cwd=str(root), capture_output=True, text=True, check=True
    ).stdout.strip()

    # 1. Full initial index
    idx_raw, idx_ms = run_cli(["index", "--json"], root)
    idx = json.loads(idx_raw)

    db_path = cm_dir / "codemesh.db"
    db_mb = db_path.stat().st_size / (1024 * 1024)

    con = sqlite3.connect(db_path)
    edge_breakdown = {}
    for etype, conf, cnt in con.execute(
        "SELECT type, confidence, COUNT(*) FROM tx_edges WHERE xmax IS NULL GROUP BY type, confidence"
    ).fetchall():
        edge_breakdown[f"{etype}:{conf}"] = cnt
    total_src_lines = con.execute("SELECT COALESCE(SUM(line_count), 0) FROM tx_files WHERE xmax IS NULL").fetchone()[0]
    con.close()

    # 2. Zero-change stat sync
    noop_raw, noop_ms = run_cli(["sync", "--json"], root)
    noop = json.loads(noop_raw)
    assert noop["changed"] is False

    # 3. Atlas cold + warm + determinism
    atlas_args = ["atlas"] if cfg["atlas_scope"] == "." else ["atlas", cfg["atlas_scope"]]
    a1, atlas_cold_ms = run_cli(atlas_args, root)
    a2, atlas_warm_ms = run_cli(atlas_args, root)
    assert a1 == a2, f"{cfg['name']}: atlas not deterministic!"

    # 4. Large-file surgical navigation: outline + exact target method slice vs whole-file Read
    hub_path = root / cfg["hub_file"]
    hub_text = hub_path.read_text("utf-8")
    hub_lines = hub_text.splitlines()
    hub_bytes = len(hub_text.encode("utf-8"))

    outline_text, outline_ms = run_cli(["outline", cfg["hub_file"]], root)
    outline_bytes = len(outline_text.encode("utf-8"))

    loc_sym_raw, _ = run_cli(["locate", cfg["hub_symbol"], "--path", cfg["hub_file"], "--json"], root)
    loc_sym = json.loads(loc_sym_raw)
    exact_defs = [d for d in loc_sym["definitions"] if d["name"] == cfg["hub_symbol"]] or loc_sym["definitions"]
    # Pick the largest implementation span if overloaded (e.g. Python @overload stubs)
    best_def = max(exact_defs, key=lambda d: d["lineEnd"] - d["lineStart"])
    method_slice = "\n".join(hub_lines[best_def["lineStart"] - 1 : best_def["lineEnd"]])
    surgical_bytes = outline_bytes + len(method_slice.encode("utf-8"))
    large_file_saved_pct = round((1 - surgical_bytes / hub_bytes) * 100, 1)

    # 5. Raw rg vs codemesh locate noise comparison
    rg_hits, rg_bytes = run_rg_bytes(cfg["rg_symbol"], root)
    cm_loc_text, locate_ms = run_cli(["locate", cfg["rg_symbol"]], root)
    cm_loc_bytes = len(cm_loc_text.encode("utf-8"))

    # 6. 4-category Retrieval Recall@5
    query_results = []
    recall_hits = 0
    for qtype, q, expected_path_prefix in cfg["queries"]:
        q_raw, _ = run_cli(["locate", q, "--json"], root)
        q_data = json.loads(q_raw)
        top_paths = [d["path"] for d in q_data["definitions"][:5]] + [r["path"] for r in q_data["references"][:5]]
        hit = any(p == expected_path_prefix or p.startswith(expected_path_prefix) for p in top_paths)
        if hit:
            recall_hits += 1
        query_results.append({"type": qtype, "query": q, "expected": expected_path_prefix, "hit": hit})

    # 7. Live MVCC edit -> delta sync -> diff -> revert (CAS hit!)
    try:
        # Insert 5 comment lines at top (shifting every symbol below) AND tweak one line in hub file
        shift_header = "\n".join([f"{cfg['edit_comment']} {i}" for i in range(1, 6)]) + "\n"
        needle = cfg["edit_needle"]
        if needle in hub_text:
            edited = shift_header + hub_text.replace(needle, f"{needle} {cfg['edit_comment']}", 1)
        else:
            edited = shift_header + hub_text + f"\n{cfg['edit_comment']} tail\n"

        hub_path.write_text(edited, "utf-8")
        os.utime(hub_path, (time.time() + 5, time.time() + 5))

        edit_sync_raw, edit_sync_ms = run_cli(["sync", "--json"], root)
        edit_sync = json.loads(edit_sync_raw)

        diff_text, diff_ms = run_cli(["tx", "diff", "--since-tx", "1"], root)
        diff_json = json.loads(run_cli(["tx", "diff", "--since-tx", "1", "--json"], root)[0])
        diff_bytes = len(diff_text.encode("utf-8"))

        # Revert back to exact original bytes -> MUST be 100% CAS hit, 0 Tree-sitter re-parses!
        hub_path.write_text(hub_text, "utf-8")
        os.utime(hub_path, (time.time() + 10, time.time() + 10))
        rev_raw, rev_ms = run_cli(["sync", "--json"], root)
        rev = json.loads(rev_raw)
        assert rev["casHits"] == 1 and rev["casMisses"] == 0, f"Expected CAS hit on revert, got {rev}"

        # Verify outline --since-tx 1 short-circuits after reverting to identical content!
        short_out, short_ms = run_cli(["outline", cfg["hub_file"], "--since-tx", "1"], root)
        assert "[UNCHANGED" in short_out
    finally:
        # Always leave cloned repo pristine
        hub_path.write_text(hub_text, "utf-8")

    return {
        "repo": cfg["name"],
        "commit": commit,
        "language": cfg["lang"],
        "files": idx["filesScanned"],
        "symbols": idx["symbolsIndexed"],
        "edges_total": idx["edgesCreated"],
        "total_lines": total_src_lines,
        "db_mb": round(db_mb, 2),
        "edges": edge_breakdown,
        "timing_ms": {
            "initial_index": round(idx_ms, 1),
            "noop_sync": round(noop_ms, 1),
            "atlas_cold": round(atlas_cold_ms, 1),
            "atlas_warm": round(atlas_warm_ms, 1),
            "outline_hub": round(outline_ms, 1),
            "outline_unchanged": round(short_ms, 1),
            "locate": round(locate_ms, 1),
            "single_file_edit_sync": round(edit_sync_ms, 1),
            "revert_cas_sync": round(rev_ms, 1),
            "tx_diff": round(diff_ms, 1),
        },
        "mvcc_cas": {
            "atlas_deterministic": a1 == a2,
            "revert_cas_hits": rev["casHits"],
            "revert_cas_misses": rev["casMisses"],
            "diff_summary": diff_json["summary"],
            "diff_bytes": diff_bytes,
            "diff_vs_reread_saved_pct": round((1 - diff_bytes / hub_bytes) * 100, 1),
        },
        "density": {
            "atlas_bytes": len(a1.encode("utf-8")),
            "hub_file": cfg["hub_file"],
            "hub_lines": len(hub_lines),
            "hub_bytes": hub_bytes,
            "outline_bytes": outline_bytes,
            "outline_plus_method_bytes": surgical_bytes,
            "large_file_saved_pct": large_file_saved_pct,
            "rg_hits": rg_hits,
            "rg_bytes": rg_bytes,
            "locate_bytes": cm_loc_bytes,
        },
        "retrieval": {
            "recall_at_5": f"{recall_hits}/{len(cfg['queries'])}",
            "details": query_results,
        },
    }


def main() -> None:
    results = [bench_repo(cfg) for cfg in TARGETS]
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
