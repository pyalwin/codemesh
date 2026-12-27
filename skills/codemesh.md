---
name: codemesh
description: MVCC codebase navigation memory — find exact files, line spans, lossless AST outlines, dependency graphs, and structural deltas so native Read/Edit stays surgical.
---

# Codemesh: MVCC Codebase Navigation Memory

Codemesh is persistent, versioned structural memory for this repository. It does **not** replace your native `Read` or `Edit` tools — it tells you **which file and exact `Lstart-Lend` to read** in 1 call, and tracks what changed across MVCC transactions (`[tx:N]`).

## Workflow

1. **Orient once (`codemesh_atlas`)**: Get the canonical module tree, hub files, top symbols, and inter-module import graph in one call instead of running `Glob`/`ls` loops.
2. **Locate exact coordinates (`codemesh_locate`)**: Search by symbol name, concept, or literal error/body text. Returns **Definitions** and **References** (mapped to their enclosing symbols) with exact `path:Lstart-Lend` and caller/callee counts.
3. **Avoid blind 1,000-line reads (`codemesh_outline`)**: Before reading a large file or class, get its lossless AST skeleton (imports, signatures, 1-line docs, exact `Lstart-Lend` per member), then call native `Read(path, offset, limit)` on only the lines you need.
4. **Trace impact (`codemesh_graph`)**: Follow callers, callees, `imports`, `extends`, and git co-changes with `[resolved]`/`[inferred]` confidence and exact coordinates at every hop.
5. **Track changes without re-reading (`codemesh_tx`)**: Every response stamps `[tx:N]`. After edits, handoffs, or compaction, call `codemesh_tx({ action: "diff", sinceTx: N })` to see only `MODIFIED` bodies (re-read) versus `MOVED` line shifts (body unchanged — skip re-read).
6. **Pin verified invariants (`codemesh_memory`)**: Save non-obvious gotchas bound to a symbol's content hash. They survive line moves and rollbacks via MVCC and surface automatically in future queries.
