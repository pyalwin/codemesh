# Codemesh

**A versioned (MVCC), content-addressed code navigation index and zero-turn Read-ledger hook for AI coding agents.**

Every codebase has the same canonical navigation structure no matter how many times an agent reads it. Today, coding agents repeatedly re-read unchanged files across multi-turn sessions, post-edit review loops, and large repositories — wasting tokens and latency.

Codemesh sits alongside the filesystem (like [Glean](https://glean.software/), [Salsa](https://salsa-rs.github.io/salsa/), or Git's index). **Disk and Git remain the source of truth**, and agents **keep their native `Read` and `Edit` tools**. Codemesh adds:
1. A **zero-turn MVCC Read-Ledger Harness Hook** (`codemesh hook`) for **Claude Code** and **Antigravity (`agy` / App / IDE)** that automatically deduplicates unchanged repeat reads and replaces post-edit full-file re-reads with exact symbol deltas — with **zero MCP tool schema overhead** and **zero extra turns**.
2. A **standalone CLI & optional MCP server** with 6 orthogonal MVCC navigation primitives (`atlas`, `locate` with multi-query batching, `outline`, `graph`, `tx`, `memory`).

---

## How It Works: Two-Layer CAS + MVCC Index

Stored in a single local SQLite WAL file (`.codemesh/codemesh.db`) with zero external services, vector databases, or LLM calls:

1. **Layer A — Immutable Content-Addressed Facts (CAS):** Keyed by `sha256(parserVersion, language, bytes)` (`cas_files`, `cas_symbols`). Each unique `(language, content)` is parsed with Tree-sitter **once, ever** — storing symbols, exact line spans, signatures, 1-line docstrings, per-symbol `body_hash`, import bindings, `extends`/`implements`, receiver-aware calls (including Go method receivers & Python submodule imports), and a lossless AST outline. Branch switches and rollbacks hit CAS with **0 re-parses**.
2. **Layer B — MVCC Workspace Snapshots (`xmin` / `xmax`):** Every index or incremental disk sync commits an atomic transaction (`tx_id`). Live queries hit partial indexes (`WHERE xmax IS NULL`); pinned reads verify snapshot hashes on disk (`asOfTx`); unresolved imports are tracked so newly added files re-link waiting importers automatically; and `tx diff` classifies every symbol change mathematically:
   - **`MODIFIED`** (`body_hash` changed) → exact updated `Lstart-Lend` + bounded inline preview.
   - **`MOVED`** (lines shifted, `body_hash` unchanged) → skip re-reading!
   - **`ADDED` / `DELETED`** → exact structural additions/removals.
3. **Layer C — Session Read Ledger & Harness Hook (`codemesh hook`):** Tracks `(session_id, path, line_start, line_end, tx_id, file_hash)` transparently behind native `Read` / `read_file`. Clears automatically on `PreCompact`, includes an explicit retry safety valve, and always fails open (`{}`) on non-indexed files, tiny slices, or large refactors.

---

## Quick Start

### 1. Install & Index

```bash
npm install && npm run build
CODEMESH_PROJECT_ROOT=/path/to/repo node dist/cli.js index
```

### 2. Enable Zero-Turn MVCC Read-Ledger Hook (Recommended)

Print ready-to-use hook config for **Claude Code** (`.claude/settings.local.json`) or **Antigravity** (`.agents/hooks.json`):

```bash
# Claude Code (PreToolUse + PostToolUse on Read, PreCompact reset)
node dist/cli.js hook config claude

# Antigravity CLI / App / IDE (PostToolUse overwriteResult on read_file)
node dist/cli.js hook config agy
```

### 3. CLI-First Navigation (or Optional MCP)

Live benchmarks across Claude Code, Antigravity CLI, and Codex show **CLI-first** avoids MCP tool schema prefix bloat and deferred `ToolSearch` turns on short sessions. Use MCP when your agent lacks shell access or runs long multi-turn sessions on large codebases:

```bash
# Batch multiple lookups in 1 turn
codemesh locate -q "FieldInfo.get_default" -q "cannot specify both default and default_factory"

# Lossless AST skeleton before native Read(path, offset, limit)
codemesh outline src/engine/mvcc.ts

# Multi-hop callers/callees/extends (depth > 3 clamps cleanly; auto-skips @overload stubs)
codemesh graph context.go:Context.AbortWithError --direction out --depth 3

# Exact MVCC structural delta with bounded inline preview of changed symbols
codemesh tx diff --since-tx 1
```

Optional MCP server config:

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

## 6 Orthogonal Navigation Primitives + Hook

| MCP Tool | CLI Command | Purpose |
|---|---|---|
| `codemesh_atlas` | `codemesh atlas [path]` | Canonical module map, hub files, top symbols (`Lstart-Lend`), imports, co-changes, and pinned notes. |
| `codemesh_locate` | `codemesh locate -q <q1> -q <q2>` | Multi-query batched symbol + FTS5 + trigram + snapshot-verified body search mapped to enclosing symbols. |
| `codemesh_outline` | `codemesh outline <target...>` | Lossless CAS AST skeleton for 1–8 files/classes with `--since-tx` unchanged short-circuit. |
| `codemesh_graph` | `codemesh graph <target>` | Multi-hop callers, callees, `imports`, `extends`, and co-changes (`[resolved]`/`[inferred]`), auto-skipping `@overload` stubs. |
| `codemesh_tx` | `codemesh tx status \| diff` | MVCC `HEAD`/history or structural diff (`MODIFIED` with bounded inline body preview vs `MOVED` shifts). |
| `codemesh_memory` | `codemesh memory pin \| list` | Hash-pinned invariants on files/symbols that survive line moves and auto-mark `STALE` on body edits. |
| *(Harness Hook)* | `codemesh hook` | Zero-turn `Read` / `read_file` deduplication & post-edit MVCC delta injection for Claude Code & Antigravity. |

---

## Empirical Live Benchmarks (Honest Cross-Agent Results)

We benchmarked Codemesh end-to-end against native tools on real open-source repos (`gin`, `hono`, `pydantic`, `ripgrep`, plus a controlled Gin `context.go` edit) across **Claude Code**, **Antigravity CLI**, and **Codex CLI**.

### 1. Multi-Turn Repeated-Read & Post-Edit Harness Hook (`eval/hook_multiturn_eval.py`)

3-turn live sessions on `gin/context.go` (Turn 1: cold read `L1-400` → Turn 2: unchanged re-read → external edit shifting `+2L` & editing `MustGet`/`GetString` → Turn 3: post-edit re-read). **Identical prompts, zero MCP schemas, 10/10 (100%) accuracy on all arms:**

| Agent / Model | Arm | Total Input | Uncached Input | T2+T3 Tool Bytes | Total Cost / Time |
|---|---|---:|---:|---:|---:|
| **Claude Code (`sonnet`)** | Native `Read` | 180,123 | 29,230 | 26,298 B | \$0.3273 / 9.31s |
| | **`codemesh hook`** | **158,948 (−11.8%)** | **18,831 (−35.6%)** | **1,109 B (−95.8%)** | **\$0.2639 (−19.4%)** / 10.11s |
| **Antigravity (`gemini-helium-medium`)** | Native `read_file` | 292,807 | 82,765 | — | 80.65s (19,148 out tok) |
| | **`codemesh hook`** | **254,181 (−13.2%)** | **70,768 (−14.5%)** | *(PostToolUse overwrite)* | **65.21s (−19.1%)** (12,195 out tok) |

On Turns 2–3 specifically in Claude Code, `codemesh hook` cut uncached input tokens by **−88.0%** (`1,425` vs `11,827`) and real billed USD by **−25.1%** (`\$0.1879` vs `\$0.2508`).

### 2. Single-Shot 1-Turn Investigations (`eval/live_ab_suite.py`, 5 Tasks × All 100% Accurate)

| Harness / Model | Version | Best Arm vs Native (Total Input) | Uncached Delta | Wall Time / Cost | Honest Takeaway |
|---|---|---:|---:|---:|---|
| **Claude Code (`sonnet`)** | `v2.1` | **CLI: −9.6%** (`433K` vs `479K`) | **−9.5%** | **−1.4% time, −8.8% USD** | CLI beat native across all 5 tasks; MCP was `+6.3%` USD due to Claude's 1-turn `ToolSearch` MCP loader. |
| **Antigravity (`gemini-helium-medium`)** | `v2.1` | CLI: +14.6% / MCP: +15.9% | +6.0% / +10.8% | +24.1% / +17.2% | **Won on large repos** (`pydantic` 3,447 files MCP **−24.7%**; `hono` CLI **−11.6%**); lost on 105-file repos (`gin`, `ripgrep`, 1-file `delta`) where native `rg`/`git diff` finishes in 2–4 calls. |
| **Codex CLI (`gpt-6.2-sol`)** | `v2.0` | MCP: +34.3% | **−18.1%** | +15.4% | Pre-`v2.1` MCP schema overhead & sequential `locate` fanout outweighed byte savings on single-shot tasks (prompted `v2.1` batching, schema slimming, and bug fixes). |

**Bottom line:** Enable **`codemesh hook`** for effortless multi-turn savings across every repo; use **Codemesh CLI** selectively for large repositories, multi-hop call graphs, and cross-session deltas rather than forcing MCP ahead of `rg`/`git diff` on tiny 1-file single-shot lookups.

---

## Supported Languages & Architecture

**Languages:** TypeScript, TSX, JavaScript/JSX, Python (package + relative + submodule imports, `extends`, `self` calls), Go (structs, embedded types, receiver methods across same-package files), Rust (`crate::`/`super::`/`mod`, traits, `impl Trait for Type`), Java, C, and C++.

```
src/
├── engine/
│   ├── schema.ts          # Typed SQLite WAL schema (CAS + MVCC + FTS5 + trigrams + unresolved_imports + read_ledger)
│   ├── types.ts           # CAS fact, MVCC snapshot, delta, note, and session types
│   ├── mvcc.ts            # CodeMeshStore: snapshot reads, atomic commits, computeDiff, GC
│   ├── sync.ts            # mtime+size fast-path, language-scoped CAS dedup, unresolved-import invalidation
│   └── index.ts           # Embeddable CodeMeshEngine facade
├── harness/
│   └── read-hook.ts       # Zero-turn MVCC Read-Ledger hook (Claude Code & Antigravity)
├── indexer/               # Tree-sitter parsers, import resolver, call binder, outline builder, git-intel, PageRank
├── query/                 # 6 orthogonal snapshot-isolated query modules
├── format/compact-text.ts # Compact LLM-native plain-text renderer with hard byte budgets
├── server.ts              # Thin 6-tool MCP stdio adapter
└── cli.ts                 # Standalone CLI + `codemesh hook`
```

```bash
npm run verify                       # tsc build + 26 Vitest tests
python3 eval/mvcc_bench.py           # deterministic MVCC/CAS micro-benchmark on src/
python3 eval/live_ab_suite.py --help # live single-shot A/B suite (Claude Code & agy)
python3 eval/hook_multiturn_eval.py  # live 3-turn Read-ledger hook A/B benchmark
```

Historical v1/vNext experiments and architecture logs are preserved in [`docs/experiments/`](docs/experiments/).

## License

MIT
