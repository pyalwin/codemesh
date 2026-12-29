---
name: codemesh
description: Versioned (MVCC), content-addressed code navigation index and zero-turn Read-ledger hook — use selectively via CLI on large repos or multi-session edits so native Read/Edit stays surgical without extra MCP round-trips.
---

# Codemesh: MVCC Code Navigation Index & Read-Ledger Hook

Codemesh sits alongside the filesystem (like Glean/Salsa/Git's index). **Disk and Git remain the source of truth**, and you keep your native `Read`, `Edit`, and shell tools.

## When to Use Codemesh (and When Not To)

- **Prefer CLI over MCP for short/single-shot tasks**: CLI avoids MCP schema prefix bloat and deferred `ToolSearch` turns, and composes with `&&` in a single shell call.
- **Use on medium-to-large repos (300+ files), unfamiliar subsystems, multi-hop call graphs, and cross-session / post-edit continuation**:
  - **Batch lookups in 1 call**: `codemesh locate -q "<sym1>" -q "<err string>"` (or MCP `codemesh_locate({ queries: [...] })`) instead of sequential searches.
  - **Outline large files before slicing**: `codemesh outline path/to/big_file.py` → read only the exact `Lstart-Lend` with native `Read`.
  - **Trace callers/callees/subclasses**: `codemesh graph path:Symbol --direction both --depth 2` (depth > 3 clamps cleanly; same-file `@overload` stubs are auto-skipped).
  - **Post-edit / post-compaction deltas**: `codemesh tx diff --since-tx N` classifies `MODIFIED` bodies (with bounded inline source preview) vs `MOVED` line shifts (`skip re-read`).
  - **Pin invariants**: `codemesh memory pin path:Symbol "<invariant>"` binds notes to `body_hash` so they survive line shifts and turn `STALE` only when the body actually changes.
- **Skip Codemesh on tiny 1-file diffs or small repos where you already have the exact path/string**: native `rg`, `Read`, or `git diff` already finishes in 1–2 turns with zero overhead.
- **Zero-turn Read deduplication (Harness Hook)**: When `codemesh hook` is enabled (`.claude/settings.local.json` or `.agents/hooks.json`), repeated reads of unchanged spans return `[UNCHANGED]` and post-edit re-reads return compact MVCC symbol deltas automatically — zero extra turns and zero MCP schema overhead.
