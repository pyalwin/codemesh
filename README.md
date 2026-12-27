# Codemesh

**A versioned (MVCC), content-addressed code navigation index for AI coding agents.**

Every codebase has the same canonical navigation structure no matter how many times an agent reads it. Today, coding agents re-derive that structure from scratch on every session, subagent, and compaction via repeated `Glob`, `Grep`, and whole-file `Read` calls — wasting tokens and drifting into wrong files or missed callers.

Codemesh sits alongside the filesystem (like [Glean](https://glean.software/), [Salsa](https://salsa-rs.github.io/salsa/), or Git's index). **Disk and Git remain the source of truth**, and agents **keep their native `Read` and `Edit` tools**. Codemesh supplies deterministic, snapshot-isolated navigation coordinates (`file:Lstart-Lend`), lossless AST outlines, typed dependency graphs, and exact structural deltas (`MODIFIED` vs `MOVED`).

---

## How It Works: Two-Layer CAS + MVCC Index

Stored in a single local SQLite WAL file (`.codemesh/codemesh.db`) with zero external services, vector databases, or LLM calls:

1. **Layer A — Immutable Content-Addressed Facts (CAS):** Keyed by file SHA-256 (`cas_files`, `cas_symbols`). Each unique file content is parsed with Tree-sitter **once, ever** — storing symbols, exact line spans, signatures, 1-line docstrings, per-symbol `body_hash`, import bindings, `extends`/`implements`, receiver-aware calls, and a lossless AST outline. Branch switches and rollbacks hit CAS with **0 re-parses**.
2. **Layer B — MVCC Workspace Snapshots (`xmin` / `xmax`):** Every index or incremental disk sync commits an atomic transaction (`tx_id`). Live queries hit partial indexes (`WHERE xmax IS NULL`); historical/concurrent reads pin `asOfTx`; and `tx diff` classifies every symbol change mathematically:
   - **`MODIFIED`** (`body_hash` changed) → re-read exact updated `Lstart-Lend`.
   - **`MOVED`** (lines shifted, `body_hash` unchanged) → skip re-reading!
   - **`ADDED` / `DELETED`** → exact structural additions/removals.
3. **Auto-Sync & Horizon-Safe GC:** Before serving `HEAD` queries, an `mtime+size` fast-path checks for dirty files and commits an atomic delta transaction (~10ms), eliminating `stale`-index retry loops. `codemesh gc` prunes dead historical versions while respecting active session watermarks (`xmin` horizon).

---

## Quick Start

### Install & Index

```bash
npm install && npm run build
CODEMESH_PROJECT_ROOT=/path/to/repo node dist/cli.js index
```

### MCP Configuration (Claude Code, Cursor, Codex, Windsurf)

```json
{
  "mcpServers": {
    "codemesh": {
      "command": "npx",
      "args": ["-y", "@pyalwin/codemesh"],
      "env": {
        "CODEMESH_PROJECT_ROOT": "/absolute/path/to/your/project"
      }
    }
  }
}
```

---

## 6 Orthogonal Navigation Primitives (MCP & CLI)

All outputs stamp `[tx:N]`, enforce a strict `maxBytes` budget, emit compact plain text by default (~3× denser than pretty JSON), and support `--json` on CLI for scripts and future harnesses.

| MCP Tool | CLI Command | Purpose |
|---|---|---|
| `codemesh_atlas` | `codemesh atlas [path]` | Canonical module map, hub files, top symbols (`Lstart-Lend`), inter-module imports, git co-changes, and pinned notes. Byte-identical across runs. |
| `codemesh_locate` | `codemesh locate <query>` | Unified exact symbol + FTS5 + trigram + **span-projected body search** (`rg` / fallback). Separates **Definitions** from **References** mapped to their enclosing symbol. |
| `codemesh_outline` | `codemesh outline <target...>` | Lossless AST skeleton for 1–8 files/classes from CAS (imports, signatures, 1-line docs, calls, exact `Lstart-Lend`). Supports `--since-tx` unchanged short-circuit. |
| `codemesh_graph` | `codemesh graph <target>` | Multi-hop callers, callees, `imports`, `extends`/`implements`, and git co-changes with `[resolved]` / `[inferred]` confidence and exact coordinates. |
| `codemesh_tx` | `codemesh tx status \| diff` | Current MVCC `HEAD`/sessions/log, or structural delta (`--since-tx`) distinguishing `MODIFIED` bodies from `MOVED` line shifts. |
| `codemesh_memory` | `codemesh memory pin \| list` | Pin concise invariants to a file or symbol's `body_hash`. Survives line shifts & rollbacks, turns `STALE` only on body edits, and surfaces automatically in other queries. |

### Example Agent Loop

```bash
# 1. Orient once at repo or subsystem level
codemesh atlas src

# 2. Locate a symbol or literal error string (with enclosing symbol spans)
codemesh locate computeDiff
codemesh locate "Invalid MVCC diff range"

# 3. Inspect a large file's lossless AST outline before calling native Read(path, offset, limit)
codemesh outline src/engine/mvcc.ts

# 4. Trace callers, callees, imports, and inheritance
codemesh graph CodeMeshStore.computeDiff --direction both --depth 2

# 5. After edits or compaction, see only what changed since tx:1
codemesh tx diff --since-tx 1

# 6. Vacuum old MVCC history safely (respecting active session horizons)
codemesh gc --keep-tx 100
```

---

## Supported Languages

TypeScript, TSX, JavaScript/JSX, Python (package + relative imports, `extends`, `self` calls), Go (structs, embedded types, receiver methods), Rust (`crate::`/`super::`/`mod`, traits, `impl Trait for Type`), Java, C, and C++.

---

## Architecture

```
src/
├── engine/
│   ├── schema.ts          # Typed SQLite WAL schema (CAS + MVCC + FTS5 + trigrams + sessions)
│   ├── types.ts           # CAS fact, MVCC snapshot, delta, note, and session types
│   ├── mvcc.ts            # CodeMeshStore: snapshot reads, atomic commits, computeDiff, GC
│   ├── sync.ts            # mtime+size fast-path, CAS dedup, incremental edge re-linking
│   └── index.ts           # Embeddable CodeMeshEngine facade (MCP, CLI, future harness seam)
├── indexer/
│   ├── languages.ts       # Extension -> Tree-sitter grammar registry (with .tsx fix)
│   ├── parser.ts          # Multi-language AST walkers producing immutable CasFileFacts
│   ├── import-resolver.ts # Language-aware cross-file import resolver
│   ├── call-binder.ts     # Import/receiver/extends-aware edge resolver (resolved | inferred)
│   ├── outline-builder.ts # Deterministic lossless AST outline generator
│   ├── git-intel.ts       # Git churn & co-change extractor
│   └── pagerank.ts        # Directed PageRank centrality scoring
├── query/                 # 6 orthogonal snapshot-isolated query modules
├── format/compact-text.ts # Compact LLM-native plain-text renderer with hard byte budgets
├── server.ts              # Thin 6-tool MCP stdio adapter
└── cli.ts                 # Thin CLI adapter (compact text + --json)
```

---

## Deterministic Benchmark & Verification

```bash
npm run verify              # tsc build + Vitest suite
python3 eval/mvcc_bench.py  # deterministic MVCC/CAS benchmark on src/
```

Measured on `src/` (22 TypeScript files, 213 symbols, 283 edges, 221 KB) via [`eval/mvcc_bench.py`](eval/mvcc_bench.py):

- **Atlas vs corpus:** 2,734 B vs 221,360 B (**−98.8%**), byte-identical across repeated calls
- **Large-file surgical read (`outline` + target span vs 1,264-line `mvcc.ts`):** 11,921 B vs 41,795 B (**−71.5%**)
- **MVCC `tx diff` (2 `MODIFIED` + 54 `MOVED` symbols vs re-reading `mvcc.ts`):** 438 B vs 41,795 B (**−99.0%**)
- **Edit revert:** 1/1 CAS cache hit, **0 Tree-sitter re-parses**
- **Retrieval Recall@5 (exact, leaf, FTS concept, span-projected body literal):** **4/4**

Historical v1/vNext experiments and architecture logs are preserved in [`docs/experiments/`](docs/experiments/).

---

## License

MIT
