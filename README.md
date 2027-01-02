# Codemesh v2

**A versioned (MVCC), content-addressed code navigation index and zero-turn Read-ledger hook for AI coding agents.**

Every codebase has the same canonical structure no matter how many times an agent reads it. Without persistent structural memory, coding agents repeatedly re-derive call graphs, grep across thousands of files, and re-read unchanged 1,000-line files across turns, edits, and compactions — burning tokens and drifting into wrong symbols.

Codemesh sits alongside the filesystem like [Glean](https://glean.software/), [Salsa](https://salsa-rs.github.io/salsa/), or Git's index — stored in a single local SQLite WAL file (`.codemesh/codemesh.db`) with **zero external services, vector databases, or LLM calls**. Disk and Git remain the source of truth, and agents keep their native `Read`, `Edit`, and shell tools.

---

## Headline Empirical Results (Live Agent Benchmarks)

Tested end-to-end against native tools on real open-source repositories (`pydantic`, `hono`, `gin`, `ripgrep`) across **Claude Code**, **Antigravity CLI**, and **Codex CLI** (all evaluated runs verified against live test suites or disk-grounded fact/citation checks):

| Workload | Agent / Model | Codemesh vs Native | Key Finding |
|---|---|---|---|
| **Deep Research (3,447-file `pydantic`)** | Claude Code (`haiku`) | **−28.2% USD**, **−33.4% input**, **−27.8% turns**, **−20.7% time** | Eliminated enclosing-symbol hallucination (`PrivateAttr`), lifted citation grounding (`87.8% → 93.5%`), and matched `opus` Native completeness at **35.6× lower cost** ($0.038 vs $1.357). |
| **4-Turn Dev Lifecycle (`hono`, ABBA)** | Claude Code (`sonnet`) | **−16.9% USD**, **−20.3% uncached**, **−13.4% input**, **−10.4% time** | Won both counterbalanced pairs regardless of run order ($0.258–$0.261 vs native $0.289–$0.336); 100% live `vp test` pass. |
| **Multi-Turn Repeat & Post-Edit `Read`** | Claude Code (`sonnet`) / Antigravity (`helium`) | **−29.6% USD** (−63.0% on T2–T3) / **−13.2% input, −19.1% time** | Zero-turn `codemesh hook` cut repeat/post-edit `Read` payload bytes by **−95.8%** with 0 extra turns and 0 MCP schema tokens. |
| **Small Flat Repos (~105 files, `gin`)** | Claude Code (`sonnet`, ABBA) / Antigravity (`helium`) | **+1.4% USD** (break-even) / **+14.6% input** (single-shot) | Honest boundary: native `rg` + `git diff` already finishes in 2–4 calls on tiny flat repos. |

### When to Use Codemesh (and When Not To)

- **Always enable `codemesh hook`** in indexed repos — it has zero cold-start or schema overhead and saves 13%–30% automatically whenever an agent re-reads unchanged or edited files.
- **Use `codemesh` CLI** on **medium-to-large repos (300+ files)**, **fast/cheap models (`haiku`, `flash`, `helium`)**, **multi-turn feature/review sessions**, **multi-hop call graphs**, and **post-edit deltas**.
- **Prefer CLI over MCP** for short/single-shot sessions (avoids fixed MCP tool schema prefix replay and Claude Code's deferred `ToolSearch` turn). Use MCP when an agent has no shell tool or runs long multi-turn sessions on large repos.
- **Skip standalone Codemesh lookups** on trivial 1-file diffs or tiny repos where you already know the exact path and string — native `rg`, `Read`, or `git diff` is already optimal there.

---

## Quick Start

### 1. Install & Index a Repository

```bash
npm install && npm run build
CODEMESH_PROJECT_ROOT=/path/to/repo node dist/cli.js index
```

### 2. Enable the Zero-Turn MVCC Read-Ledger Hook (Recommended)

Generate ready-to-paste hook config for **Claude Code** (`.claude/settings.local.json`) or **Antigravity CLI / App / IDE** (`.agents/hooks.json`):

```bash
# Claude Code (PreToolUse + PostToolUse on Read, automatic reset on PreCompact)
node dist/cli.js hook config claude

# Antigravity (PostToolUse overwriteResult on read_file — zero deny friction)
node dist/cli.js hook config agy
```

### 3. CLI-First Navigation

All CLI commands emit compact plain text stamped with `[tx:N]` by default (~3× denser than JSON), enforce a hard `maxBytes` budget, and support `--json` for scripts and harnesses:

```bash
# 1. One-shot source-backed investigation (numbered source + callsites/conditions + callers + tests + unresolved)
#    Uses the shared session ledger to skip unchanged source & metadata on follow-up calls
codemesh investigate src/_pytest/runner.py:runtestprotocol --intent modify --budget 4096 --session s1

# 2. Batch multiple targets or skip source if you already read the file via shell (`--no-source`)
codemesh investigate src/runner.py:runtestprotocol src/runner.py:SetupState --session s1 --budget 6000
codemesh investigate src/runner.py:runtestprotocol --no-source --intent debug

# 3. Session-deduplicated file/range reads for shell-based agents (shares ledger with `investigate`)
codemesh read src/main.py:250-400 --session s1
codemesh session record-read src/runner.py --session s1   # register external cat/sed reads

# 4. Orient once at repo or subsystem level (byte-identical across runs)
codemesh atlas src

# 5. Batch up to 8 symbol/concept/literal lookups in a single turn
codemesh locate -q "FieldInfo.get_default" -q "cannot specify both default and default_factory" --path pydantic

# 6. Trace callers, callees (with callsites & control-flow conditions), imports, extends, and co-changes
codemesh graph context.go:Context.AbortWithError --direction out --depth 3

# 7. After edits or merges, see only MODIFIED bodies (with inline preview) vs MOVED shifts
codemesh tx diff --since-tx 1

# 8. Pin hash-bound invariants that survive line shifts and auto-mark STALE on body edits
codemesh memory pin src/engine/mvcc.ts:CodeMeshStore.computeDiff "Requires sinceTx <= toTx"

# 9. Archive bulky command/test logs externally (deterministic summaries, zero LLM calls) & manage 3-layer working context
pytest -q | codemesh obs record --session s1 --cmd "pytest -q" --exit 1
codemesh obs get obs-0001 --session s1 --grep "AssertionError"
codemesh context init --session s1 --task "Fix retry teardown behavior"
codemesh context add --session s1 --kind decision "Keep checkpoint boundaries deterministic"
codemesh context focus --session s1 src/_pytest/runner.py:runtestprotocol --pin
codemesh context build --session s1

# 10. Transparent v2.6 layer (zero agent modifications, zero LLM calls)
codemesh context select --task "Add GetStringOrDefault matching GetString" --session s1 --budget 3500
codemesh context should-compact --session s1 --current-tokens 28000 --epoch-turns 8 --provider anthropic_5m
codemesh wrap --session s1 -- pytest -q                  # compress bulky/failing logs + link failing source
codemesh shim install                                     # optional PATH shims (pytest, go, cargo, vitest, jest, npx)
codemesh proxy --provider anthropic --port 8787           # ANTHROPIC_BASE_URL=http://127.0.0.1:8787
```

### 4. Optional MCP Server Configuration

For clients without shell access or long multi-turn sessions (Claude Code, Cursor, Codex, Antigravity):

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

## Architecture: Three-Layer CAS + MVCC + Read Ledger

```text
  Disk & Git (Source of Truth)
        │
        ▼  mtime+size fast-path + language-scoped CAS dedup + version-aware upgrade
┌──────────────────────────────────────────────────────────────────────┐
│  .codemesh/codemesh.db  (Local SQLite WAL — Zero External Services)  │
│                                                                      │
│  Layer A: Content-Addressed Fact Store (CAS)                         │
│    Keyed by sha256(parserVersion, language, bytes)                   │
│    Tree-sitter AST -> symbols, Lstart-Lend, signatures, 1-line docs, │
│    body_hash, imports, extends, typed receiver calls + callsites +   │
│    enclosing control-flow conditions, AST outline                    │
│                                                                      │
│  Layer B: MVCC Snapshot Log (xmin / xmax)                            │
│    transactions, tx_files, tx_symbols, tx_edges (WHERE xmax IS NULL) │
│    FTS5 + native trigram FTS, unresolved_imports, memory_notes       │
│                                                                      │
│  Layer C: Session Watermarks, Read Ledger & Investigate Ledger       │
│    sessions (GC xmin-horizon) + read_ledger (exact delivered ranges) │
│    + investigate_ledger (metadata hashes) powering `codemesh hook`,  │
│    `codemesh read`, and `codemesh investigate --session`             │
└──────────────────────────────────────────────────────────────────────┘
        │                                       │
        ▼                                       ▼
  CLI / Optional MCP                      `codemesh hook`
  (7 orthogonal primitives +              (transparent Read/read_file
   cross-tool `read` / `session`)          dedup & MVCC delta overlay)
```

### Core Guarantees

- **Zero redundant re-parsing & automatic upgrades:** Branch switches, reverts, and identical file copies hit CAS with 0 Tree-sitter parses. Keys include `(parserVersion, language, bytes)`, and `engine_meta` persists `index_generation` (`PARSER_VERSION:BINDER_VERSION`) so upgrading Codemesh automatically refreshes stale edges without needing `--force`.
- **Snapshot isolation (`asOfTx`):** Every MVCC read evaluates `xmin <= tx AND (xmax IS NULL OR xmax > tx)`. Pinned `locate` queries verify disk content hashes before projecting body hits, skipping modified files and flagging incomplete search explicitly.
- **High-precision call graph & execution semantics:** Resolves typed receivers across TS/JS, Python, Go, and Rust (invalidating bindings on unknown-type reassignment), tracks Go same-package calls, isolates production code from `tests/`/`testing/` fixtures, suppresses container/external-module/local-callback false inferences, stops BFS at speculative `inferred` edges with transitive path confidence, preserves every callsite + enclosing `if`/`except`/`finally`/`for` condition, and invalidates stale `inferred` edges incrementally when new symbols create ambiguity.
- **Budget-exact session deduplication:** `investigate` and `read` fit source lines strictly within the post-metadata UTF-8 budget *before* recording delivered intervals in `read_ledger`, so follow-up calls fetch only unread line ranges without ever hiding clipped lines or re-emitting unchanged metadata.
- **Mathematical delta classification (`tx diff`):** `MODIFIED` (`body_hash` changed) returns exact new spans + bounded inline preview; `MOVED` (line shift only) collapses into a 1-line summary.
- **Safe zero-turn hook (`codemesh hook`):** First reads pass through verbatim; unchanged repeats return a ~180 B `[UNCHANGED]` notice; post-edit re-reads return only the compact MVCC delta; `PreCompact` clears the session ledger; non-indexed repos always fail open (`{}`).

---

## Command & Tool Reference

| Primitive | CLI | MCP Tool | Purpose |
|---|---|---|---|
| **Investigate** | `codemesh investigate <target...>` | `codemesh_investigate` | Source-backed, session-deduplicated dossier (1–6 targets): numbered source (or large-class skeleton / `--no-source`), callsites & conditions, callers, relevant tests, unresolved calls; `--intent modify\|understand\|debug`. |
| **Read / Session** | `codemesh read <target...>` / `session record-read` | *(CLI)* | Session-deduplicated numbered file/range/symbol reader and external read recorder sharing the MVCC `read_ledger` for shell-based agents. |
| **Observations** | `codemesh obs record \| get \| list` | *(CLI)* | Deterministic multi-framework log/test/build/diff compressor (zero LLM calls) backed by a SQLite archive (`obs-XXXX`) for paged/grep retrieval. |
| **Context** | `codemesh context init \| add \| done \| focus \| evict \| checkpoint \| build \| select \| should-compact` | *(CLI)* | Three-layer prefix-cache-safe working context (L1 frozen, L2 checkpointed, L3 active source), zero-LLM automatic task-to-symbol selection, and cache-aware break-even compaction decisions. |
| **Wrap / Shim** | `codemesh wrap -- <cmd...>` / `shim install` | *(CLI)* | Transparent command wrapper and PATH shims that archive bulky/failing test output (`obs-XXXX`) and link failing locations to source spans while preserving exit codes. |
| **API Proxy** | `codemesh proxy [--provider anthropic\|openai]` | *(HTTP Proxy)* | Zero-dependency reverse proxy with memoized tail-only compression of shell/test output only (source reads, searches and edits are always verbatim), live-duplicate read dedup, per-conversation `<codemesh_auto_context>` injection (rebuilt from the current index for every fresh conversation, byte-identical on later turns), SSE usage sniffing, and `/_codemesh/stats`. Compaction decisions are advisory telemetry. |
| **Atlas** | `codemesh atlas [path]` | `codemesh_atlas` | Canonical module tree, hub files, top symbol spans, inter-module imports, git co-changes, pinned notes. |
| **Locate** | `codemesh locate -q <q1> -q <q2>` | `codemesh_locate` | Multi-query batched exact + FTS5 + trigram + snapshot-verified body search with fair per-query budgets and honest cap flags. |
| **Outline** | `codemesh outline <target...>` | `codemesh_outline` | Lossless CAS AST skeleton for 1–8 files or `path:Symbol` targets; `--since-tx` short-circuits unchanged files. |
| **Graph** | `codemesh graph <target>` | `codemesh_graph` | Production-first DFS call/import/extends tree with callsites, control-flow conditions, path-propagated confidence, and `--include-tests`/`--expand-inferred`. |
| **Tx** | `codemesh tx status \| diff` | `codemesh_tx` | MVCC `HEAD`/history or structural diff (`--since-tx`, optional `--no-body`). |
| **Memory** | `codemesh memory pin \| list` | `codemesh_memory` | Hash-pinned invariants bound to file/symbol content hashes with automatic MVCC freshness (`fresh` / `stale` / `deleted`). |
| **Hook** | `codemesh hook` / `hook config <claude\|agy>` | *(Harness Hook)* | Zero-turn `Read`/`read_file` deduplication, post-edit MVCC delta injection, and Claude `Bash` transparent test wrapping + shell-read ledger registration. |
| **Lifecycle** | `codemesh index \| sync \| gc` | *(CLI)* | Initial index, fast `mtime+size` incremental sync, horizon-safe MVCC vacuum. |

---

## Full Empirical Benchmarks

All evaluation harnesses live in [`eval/`](eval/) and can be re-run directly.

### 1. Realistic 4-Turn Developer Lifecycle — Warmup + ABBA Counterbalanced (`eval/dev_workflow_eval.py`)

8 full 4-turn sessions (32 turns) on **Claude Code (`sonnet`)**: organic onboarding → feature implementation + unit tests → non-conflicting colleague merge shifting line numbers + review follow-ups → final PR verification. Warmup-primed before Run 1; arm order reversed per repeat (`native → codemesh` on rep 1, `codemesh → native` on rep 2). All **8/8 sessions** passed independent live test suites (`go test -count=1 .` on `gin`, `npx vp test --run src/context.test.ts` on `hono`):

| Repo (2 ABBA Pairs Each) | Arm | Live Tests | Mean Time | Turns / Calls | Total Input | Uncached (`cc`) | Output | Mean Session USD |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **`hono`** (TS, 418 files) | Native | 2/2 PASS | 92.79 s | 28 / 20 | 958,169 | 89,290 | 18,095 | $0.3126 ($0.2890, $0.3361) |
| | **Codemesh v2.2** | **2/2 PASS** | **83.16 s (−10.4%)** | **27 / 19** | **830,111 (−13.4%)** | **71,195 (−20.3%)** | **15,854 (−12.4%)** | **$0.2597 (−16.9%)** ($0.2611, $0.2582) |
| **`gin`** (Go, 105 files) | Native | 2/2 PASS | **44.82 s** | **20 / 12** | **665,979** | 59,509 | **10,197** | **$0.2004** ($0.1954, $0.2053) |
| | Codemesh v2.2 | 2/2 PASS | 51.07 s (+13.9%) | 24 / 16 | 705,583 (+5.9%) | **57,029 (−4.2%)** | 11,309 (+10.9%) | $0.2031 (+1.4%) ($0.2076, $0.1985) |
| **Overall (4 ABBA Pairs)** | **Codemesh vs Native** | **8/8 PASS** | **−2.5%** | +6.3% / +9.4% | **−5.4%** | **−13.8%** | **−4.0%** | **−9.8%** ($0.2314 vs $0.2565) |

### 2. Deep-Research Quality & Cost — Low vs High Model (`eval/deep_research_eval.py`)

6-part senior-architect deep dive on **Pydantic v2 (3,447 files, 24,018 symbols)** spanning 10 internal modules with zero internal paths or symbol names given:

| Model Tier | Arm | Factual Quality (Audited on Disk) | Citation Grounding (±5L) | Time | Turns | Total Input | Uncached (`cc`) | Output | Real USD |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Low (`haiku`)** | Native | 5.5/6 — misattributed `fields.py:1601` to `ModelPrivateAttr.__init__` | 87.8% (43/49) | 153.7 s | 36 | 1,868,198 | 89,876 | 34,596 | $0.0531 |
| | **Codemesh v2.2** | **6/6 accurate** (`PrivateAttr` exact) | **93.5% (29/31)** | **121.9 s (−20.7%)** | **26 (−27.8%)** | **1,244,877 (−33.4%)** | **66,153 (−26.4%)** | **26,125 (−24.5%)** | **$0.0381 (−28.2%)** |
| **High (`opus`)** | Native | 6/6 accurate | 82.5% (33/40) | **80.2 s** | **20** | **697,369** | **129,149** | **10,506** | **$1.3570** |
| | Codemesh v2.2 | 6/6 accurate | **94.4% (34/36)** | 80.3 s (+0.2%) | 21 (+5%) | 710,656 (+1.9%) | 138,903 (+7.6%) | 10,666 (+1.5%) | $1.4389 (+6.0%) |

### 3. Multi-Turn Repeated-Read & Post-Edit Harness Hook (`eval/hook_multiturn_eval.py`)

3-turn live sessions on `gin/context.go` (`L1-400` cold read → unchanged re-read → external edit shifting `+2L` & modifying `MustGet`/`GetString` → post-edit re-read). Identical prompts, zero MCP schemas, **10/10 (100%)** accuracy on all arms:

| Agent / Model | Arm | Total Input | Uncached Input | T2+T3 Tool Bytes | True Session Cost / Time |
|---|---|---:|---:|---:|---:|
| **Claude Code (`sonnet`)** | Native `Read` | 180,123 | 29,230 | 26,298 B | $0.1427 / 9.31 s |
| | **`codemesh hook`** | **158,948 (−11.8%)** | **18,831 (−35.6%)** | **1,109 B (−95.8%)** | **$0.1005 (−29.6%)** / 10.11 s |
| **Antigravity (`gemini-helium-medium`)** | Native `read_file` | 292,807 | 82,765 | — | 80.65 s (19,148 out tok) |
| | **`codemesh hook`** | **254,181 (−13.2%)** | **70,768 (−14.5%)** | *(PostToolUse overwrite)* | **65.21 s (−19.1%)** (12,195 out tok) |

On Claude Code Turns 2–3 specifically, `codemesh hook` cut uncached input by **−88.0%** (`1,425` vs `11,827`) and marginal USD cost by **−63.0%** ($0.0245 vs $0.0662), with 0.0% overhead on cold Turn 1.

### 4. Single-Shot 1-Turn Investigations (`eval/live_ab_suite.py`, 5 Tasks × 100% Accurate)

| Harness / Model | Version | Best Arm vs Native (Input) | Uncached Delta | Time / Cost | Takeaway |
|---|---|---:|---:|---:|---|
| **Claude Code (`sonnet`)** | `v2.1` | **CLI: −9.6%** (433K vs 479K) | **−9.5%** | **−1.4% time, −8.8% USD** | CLI beat native across all 5 tasks; MCP was +6.3% USD due to 1-turn `ToolSearch` per fresh session. |
| **Antigravity (`gemini-helium-medium`)** | `v2.1` | CLI: +14.6% / MCP: +15.9% | +6.0% / +10.8% | +24.1% / +17.2% | Won on large repos (`pydantic` MCP **−24.7%**, `hono` CLI **−11.6%**); lost on 105-file repos (`gin`, `ripgrep`, 1-file `delta`). |
| **Codex CLI (`gpt-6.2-sol`)** | `v2.0` | MCP: +34.3% | **−18.1%** | +15.4% | Pre-`v2.1` MCP schema overhead & sequential `locate` fanout outweighed byte savings on short tasks (directly motivated `v2.1` batching, schema slimming, and bug fixes). |

---

## Supported Languages & Project Layout

**Languages:** TypeScript, TSX, JavaScript/JSX, Python (package, relative, and submodule imports; `extends`; `self`/`cls` calls; `@overload` handling), Go (structs, embedded types, method receivers across same-package files), Rust (`crate::`/`super::`/`mod`, traits, `impl Trait for Type`), Java, C, and C++.

```text
src/
├── engine/
│   ├── schema.ts          # Typed SQLite WAL schema (CAS + MVCC + FTS5 + trigrams + unresolved_imports + read_ledger)
│   ├── types.ts           # CAS fact, MVCC snapshot, delta, note, and session types
│   ├── mvcc.ts            # CodeMeshStore: snapshot reads, atomic commits, computeDiff, GC
│   ├── sync.ts            # mtime+size fast-path, language-scoped CAS dedup, unresolved-import invalidation
│   └── index.ts           # Embeddable CodeMeshEngine facade
├── context/
│   ├── compressor.ts        # Deterministic multi-framework observation compressor (zero LLM calls)
│   ├── compaction-policy.ts # Cache-aware economic break-even compaction model (Anthropic 5m/1h, OpenAI)
│   ├── selector.ts          # Zero-LLM automatic context selector + failing-source linker
│   └── manager.ts           # Three-layer prefix-cache-safe ContextManager (L1/L2/L3 + LRU + MVCC staleness)
├── harness/
│   ├── read-hook.ts         # Zero-turn MVCC Read/Bash hook (Claude Code & Antigravity)
│   ├── cmd-wrap.ts          # Transparent command wrapper, shell read parser, and PATH shim installer
│   └── api-proxy.ts         # Zero-dependency transparent HTTP API reverse proxy with /_codemesh/stats
├── indexer/                 # Tree-sitter parsers, import resolver, call binder, outline builder, git-intel, PageRank
├── query/                   # 8 snapshot-isolated query modules (atlas, locate, outline, graph, investigate, read, tx, memory)
├── format/compact-text.ts   # Compact LLM-native plain-text renderer with hard byte budgets
├── server.ts                # Thin 7-tool MCP stdio adapter
└── cli.ts                   # Standalone CLI + `hook` / `wrap` / `shim` / `proxy` / `obs` / `context`
```

### Verification & Reproducing Benchmarks

```bash
npm run verify                               # TypeScript build + 67 Vitest tests
python3 -m unittest discover -s eval -p test_context_ablation_bench.py
python3 eval/mvcc_bench.py                   # Deterministic CAS/MVCC micro-benchmark on src/
python3 eval/dev_workflow_eval.py --help     # Warmup + ABBA 4-turn developer lifecycle benchmark
python3 eval/deep_research_eval.py --help    # 2x2 Low vs High deep-research quality & citation audit
python3 eval/hook_multiturn_eval.py --help   # 3-turn Read-ledger hook benchmark (Claude Code & agy)
python3 eval/live_ab_suite.py --help         # 5-task single-shot A/B suite (Claude Code & agy)
```

Historical v1/vNext experiments and architecture logs are preserved in [`docs/experiments/`](docs/experiments/).

## License

MIT
