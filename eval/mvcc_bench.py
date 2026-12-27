#!/usr/bin/env python3
"""
First-Principles MVCC Navigation Memory Benchmark.

Measures real deterministic properties of Codemesh v2 on this repository:
1. Graph coverage (imports, extends, resolved vs inferred calls)
2. Retrieval Recall@5 across exact symbols, leaf methods, concepts, and body-text literals
3. Byte/token reduction vs whole-file Read & blind exploration
4. MVCC + CAS performance (initial index, zero-change stat sync, single-file edit commit,
   100% CAS hit on revert, MODIFIED vs MOVED diff accuracy, byte-identical determinism)
"""

import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI = ["node", str(REPO_ROOT / "dist" / "cli.js")]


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
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return proc.stdout.strip(), elapsed_ms


def main() -> None:
    # Work on an isolated copy of src/ + package.json + tsconfig.json so we can safely test live edits & reverts
    with tempfile.TemporaryDirectory(prefix="codemesh-bench-") as tmp:
        work = Path(tmp)
        shutil.copytree(REPO_ROOT / "src", work / "src")
        shutil.copy2(REPO_ROOT / "package.json", work / "package.json")
        shutil.copy2(REPO_ROOT / "tsconfig.json", work / "tsconfig.json")

        # 1. Initial full index
        idx_raw, idx_ms = run_cli(["index", "--json"], work)
        idx = json.loads(idx_raw)

        # 2. Zero-change stat-fast-path sync
        noop_raw, noop_ms = run_cli(["sync", "--json"], work)
        noop = json.loads(noop_raw)

        # 3. Atlas determinism & size vs raw source corpus
        atlas1, atlas_cold_ms = run_cli(["atlas", "src"], work)
        atlas2, atlas_warm_ms = run_cli(["atlas", "src"], work)
        assert atlas1 == atlas2, "Atlas output must be byte-identical across repeated calls!"

        total_src_bytes = sum(p.stat().st_size for p in (work / "src").rglob("*.ts"))
        atlas_bytes = len(atlas1.encode("utf-8"))

        # 4. Large-file surgical navigation: outline + exact target span vs whole-file Read
        mvcc_path = work / "src" / "engine" / "mvcc.ts"
        mvcc_lines = mvcc_path.read_text("utf-8").splitlines()
        whole_file_bytes = mvcc_path.stat().st_size

        outline_text, outline_ms = run_cli(["outline", "src/engine/mvcc.ts"], work)
        locate_raw, locate_ms = run_cli(["locate", "computeDiff", "--json"], work)
        locate_data = json.loads(locate_raw)
        top_def = locate_data["definitions"][0]
        assert top_def["name"] == "CodeMeshStore.computeDiff"
        targeted_slice = "\n".join(mvcc_lines[top_def["lineStart"] - 1 : top_def["lineEnd"]])
        surgical_bytes = len(outline_text.encode("utf-8")) + len(targeted_slice.encode("utf-8"))

        # 5. Body-text literal search projected to enclosing symbol
        body_raw, _ = run_cli(["locate", "Invalid MVCC diff range", "--json"], work)
        body_data = json.loads(body_raw)
        body_hit = body_data["references"][0]
        assert body_hit["enclosingSymbol"]["name"] == "CodeMeshStore.computeDiff"

        # 6. Multi-query Recall@5 suite
        queries = [
            ("exact_qualified", "CodeMeshStore.computeDiff", "CodeMeshStore.computeDiff"),
            ("exact_leaf", "resolveEdgesForFiles", "resolveEdgesForFiles"),
            ("concept_fts", "horizon garbage collection", "CodeMeshStore.gc"),
            ("body_literal", "Invalid MVCC diff range", "CodeMeshStore.computeDiff"),
        ]
        hits = 0
        for qtype, q, expected in queries:
            out_raw, _ = run_cli(["locate", q, "--json"], work)
            out = json.loads(out_raw)
            found_names = [d["name"] for d in out["definitions"][:5]] + [
                r["enclosingSymbol"]["name"] for r in out["references"][:5] if r.get("enclosingSymbol")
            ]
            if expected in found_names:
                hits += 1

        # 7. Live edit -> MVCC auto-sync -> MODIFIED vs MOVED diff -> Revert (CAS hit!)
        original_mvcc = mvcc_path.read_text("utf-8")
        # Insert 5 comment lines at top AND edit `getHeadTx` body while leaving `computeDiff` body identical
        edited_mvcc = (
            "// bench shift 1\n// bench shift 2\n// bench shift 3\n// bench shift 4\n// bench shift 5\n"
            + original_mvcc.replace(
                "SELECT COALESCE(MAX(tx_id), 0) AS head FROM transactions",
                "SELECT COALESCE(MAX(tx_id), 0) AS head FROM transactions -- edited",
            )
        )
        mvcc_path.write_text(edited_mvcc, "utf-8")
        os.utime(mvcc_path, (time.time() + 5, time.time() + 5))

        edit_sync_raw, edit_sync_ms = run_cli(["sync", "--json"], work)
        edit_sync = json.loads(edit_sync_raw)
        diff_text, diff_ms = run_cli(["tx", "diff", "--since-tx", "1"], work)
        diff_json_raw, _ = run_cli(["tx", "diff", "--since-tx", "1", "--json"], work)
        diff_json = json.loads(diff_json_raw)
        sym_by_name = {s["name"]: s["status"] for s in diff_json["symbols"]}
        assert sym_by_name.get("CodeMeshStore.getHeadTx") == "modified"
        assert sym_by_name.get("CodeMeshStore.computeDiff") == "moved"

        # Revert back -> must hit CAS with 0 re-parses!
        mvcc_path.write_text(original_mvcc, "utf-8")
        os.utime(mvcc_path, (time.time() + 10, time.time() + 10))
        revert_raw, revert_ms = run_cli(["sync", "--json"], work)
        revert = json.loads(revert_raw)
        assert revert["casHits"] == 1 and revert["casMisses"] == 0

        # 8. Unchanged outline short-circuit after tx:3 (same content as tx:1)
        short_out, _ = run_cli(["outline", "src/engine/mvcc.ts", "--since-tx", "1"], work)
        assert "[UNCHANGED" in short_out

        # Report summary
        report = {
            "index": {
                "files": idx["filesScanned"],
                "symbols": idx["symbolsIndexed"],
                "edges": idx["edgesCreated"],
                "initial_index_ms": round(idx_ms, 1),
                "noop_sync_ms": round(noop_ms, 1),
                "noop_created_tx": noop["changed"],
            },
            "mvcc_and_cas": {
                "single_file_edit_sync_ms": round(edit_sync_ms, 1),
                "revert_sync_ms": round(revert_ms, 1),
                "revert_cas_hits": revert["casHits"],
                "revert_cas_misses": revert["casMisses"],
                "diff_ms": round(diff_ms, 1),
                "diff_summary": diff_json["summary"],
                "atlas_byte_identical": atlas1 == atlas2,
                "atlas_warm_ms": round(atlas_warm_ms, 1),
                "outline_unchanged_short_circuit": True,
            },
            "retrieval_and_density": {
                "recall_at_5": f"{hits}/{len(queries)}",
                "corpus_bytes": total_src_bytes,
                "atlas_bytes": atlas_bytes,
                "atlas_compression_pct": round((1 - atlas_bytes / total_src_bytes) * 100, 1),
                "whole_mvcc_file_bytes": whole_file_bytes,
                "outline_plus_target_slice_bytes": surgical_bytes,
                "large_file_savings_pct": round((1 - surgical_bytes / whole_file_bytes) * 100, 1),
                "diff_bytes": len(diff_text.encode("utf-8")),
                "diff_vs_reread_savings_pct": round((1 - len(diff_text.encode("utf-8")) / whole_file_bytes) * 100, 1),
            },
        }
        print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
