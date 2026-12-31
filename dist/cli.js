#!/usr/bin/env node
/**
 * Codemesh v2 CLI — Standalone MVCC Codebase Navigation Memory.
 *
 * Emits ultra-compact plain text by default for agent consumption, or
 * machine-readable JSON with `--json` for scripts and future harness hooks.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodeMeshEngine, formatSelectedContext, } from "./engine/index.js";
import { createCodemeshProxyServer } from "./harness/api-proxy.js";
import { installShims, runWrappedCommand } from "./harness/cmd-wrap.js";
import { handleReadHook } from "./harness/read-hook.js";
import { formatAtlas, formatGraph, formatInvestigate, formatLocate, formatNotesList, formatOutline, formatPinResult, formatRead, formatRecordRead, formatTxDiff, formatTxStatus, } from "./format/compact-text.js";
function readVersion() {
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf-8"));
        return pkg.version ?? "2.6.0";
    }
    catch {
        return "2.6.0";
    }
}
function printHelp() {
    console.log(`codemesh ${readVersion()} — Versioned (MVCC), Content-Addressed Code Navigation Index

Usage:
  codemesh index [--force] [--json]                     Full index or incremental MVCC sync
  codemesh sync [--json]                                Fast incremental MVCC sync
  codemesh atlas [path] [--depth N] [--as-of-tx N] [--session ID] [--max-bytes N] [--json]
                                                        Canonical repo or directory architecture map
  codemesh locate <query> | -q <q1> -q <q2> [--path P] [--kind K] [--limit N] [--no-refs] [--as-of-tx N] [--json]
                                                        Unified symbol + FTS + trigram + body-text locator (supports batching)
  codemesh outline <target...> [--since-tx N] [--as-of-tx N] [--session ID] [--max-bytes N] [--json]
                                                        Lossless AST skeleton for 1-8 files or classes
  codemesh graph <target> [--direction out|in|both] [--depth N] [--edge TYPE]... [--include-tests] [--expand-inferred] [--as-of-tx N] [--json]
                                                        Multi-hop callers, callees (with callsites/conditions), imports, extends, co-changes
  codemesh investigate <target...> [--intent modify|understand|debug] [--budget N] [--depth N] [--no-source] [--expand-class] [--session ID] [--as-of-tx N] [--json]
                                                        Source-backed, session-deduplicated dossier (1-6 targets; source + deps + tests + unresolved)
  codemesh read <target...> [--session ID] [--max-bytes N] [--as-of-tx N] [--json]
                                                        Session-deduplicated numbered file/range/symbol reader sharing the MVCC read ledger
  codemesh session record-read <target...> --session ID [--json]
                                                        Register externally read file/range spans (e.g. from cat/sed) into the session read ledger
  codemesh obs record --session ID [--kind K] [--cmd STR] [--exit N] [--file P | --text STR] [--max-bytes N] [--json]
                                                        Archive raw command/test/build output (or stdin) and return deterministic summary + obs-XXXX handle
  codemesh obs get <obsId> --session ID [--from-line N] [--max-lines N] [--grep STR] [--json]
                                                        Retrieve numbered lines (or filtered matches) from an archived observation
  codemesh obs list --session ID [--limit N] [--json]   List archived observations with compression stats
  codemesh context init --session ID --task STR [--rules STR] [--l1-budget N] [--l2-budget N] [--l3-budget N] [--force] [--json]
                                                        Initialize a 3-layer prefix-cache-safe working context (L1 frozen, L2 checkpointed, L3 active)
  codemesh context add --session ID --kind decision|constraint|subtask|rejected <content...> [--json]
                                                        Record a structured decision, constraint, subtask, or rejected approach
  codemesh context done --session ID <entryId> [--status done|superseded|active] [--json]
                                                        Update a context entry status
  codemesh context focus --session ID <target> [--pin] [--json]
                                                        Add/refresh exact source lines in the active working set
  codemesh context evict --session ID <target> [--json] Evict a source target to a hash-checked pointer
  codemesh context checkpoint --session ID [--force] [--interval N] [--json]
                                                        Consolidate entries, evicted pointers, and observation index into Layer 2
  codemesh context build --session ID [--advance-turn] [--force-checkpoint] [--checkpoint-interval N] [--json]
                                                        Reconstruct the bounded 3-layer context (emits prefixHash and budget stats in --json)
  codemesh tx status [--session ID] [--json]            Show MVCC HEAD, sessions, and tx log
  codemesh tx diff [--since-tx N] [--to-tx N] [--path P] [--no-body] [--session ID] [--json]
                                                        Exact MVCC structural diff (modified vs moved)
  codemesh memory pin <target> <note> [--status verified|hypothesis] [--json]
                                                        Pin hash-bound invariant to file or symbol
  codemesh memory list [--path P] [--target T] [--as-of-tx N] [--json]
                                                        List pinned notes with MVCC freshness
  codemesh context select --task STR [--session ID] [--budget N] [--since-tx N] [--no-diff] [--json]
                                                        Zero-LLM automatic context selector (identifiers + sibling stems + 1-hop calls + MVCC diff)
  codemesh context should-compact --session ID --current-tokens N --epoch-turns T [--provider anthropic_5m|anthropic_1h|openai] [--horizon N] [--remaining-turns N] [--epoch-base N] [--hard-limit N] [--json]
                                                        Cache-aware economic compaction decision (zero LLM calls)
  codemesh wrap [--session ID] [--min-bytes N] -- <cmd...>
                                                        Execute command transparently, archiving bulky/failing output + linking failing source
  codemesh shim install [--dir PATH]                    Install transparent PATH shims (pytest, go, cargo, vitest, jest, npx)
  codemesh proxy [--port N] [--upstream URL] [--provider anthropic|openai] [--session ID] [--no-auto-select]
                                                        Transparent cache-safe HTTP API reverse proxy with /_codemesh/stats telemetry
  codemesh hook [--min-lines N]                         Zero-turn MVCC Read/Bash hook (Claude Code & Antigravity stdin JSON)
  codemesh hook config <claude|agy>                     Print ready-to-use hook config JSON for Claude Code or Antigravity
  codemesh gc [--keep-tx N] [--json]                    Horizon-safe MVCC vacuum (respects active sessions)
  codemesh --version | help

Environment:
  CODEMESH_PROJECT_ROOT   Repository root (default: cwd)`);
}
function parseArgs(argv) {
    const positionals = [];
    const flags = new Map();
    const booleanFlags = new Set([
        "json",
        "force",
        "no-refs",
        "no-body",
        "no-source",
        "no-diff",
        "no-auto-select",
        "expand-class",
        "include-tests",
        "expand-inferred",
        "pin",
        "force-checkpoint",
        "advance-turn",
        "help",
        "version",
        "v",
        "h",
    ]);
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === "--") {
            positionals.push(...argv.slice(i + 1));
            break;
        }
        if (token.startsWith("--")) {
            const eq = token.indexOf("=");
            if (eq !== -1) {
                const key = token.slice(2, eq);
                const val = token.slice(eq + 1);
                flags.set(key, [...(flags.get(key) ?? []), val]);
            }
            else {
                const key = token.slice(2);
                if (booleanFlags.has(key)) {
                    flags.set(key, ["true"]);
                }
                else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
                    flags.set(key, [...(flags.get(key) ?? []), argv[++i]]);
                }
                else {
                    flags.set(key, ["true"]);
                }
            }
        }
        else if (token === "-q" && i + 1 < argv.length) {
            flags.set("query", [...(flags.get("query") ?? []), argv[++i]]);
        }
        else if (token === "-t" && i + 1 < argv.length) {
            flags.set("target", [...(flags.get("target") ?? []), argv[++i]]);
        }
        else if (token === "-v" || token === "-h") {
            flags.set(token.slice(1), ["true"]);
        }
        else {
            positionals.push(token);
        }
    }
    return { positionals, flags };
}
function getStr(flags, key) {
    return flags.get(key)?.[0];
}
function getInt(flags, key) {
    const raw = getStr(flags, key);
    if (raw === undefined)
        return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n))
        throw new Error(`--${key} must be an integer (got "${raw}")`);
    return n;
}
function main() {
    const { positionals, flags } = parseArgs(process.argv.slice(2));
    const cmd = positionals[0];
    if (cmd === "version" || flags.has("version") || flags.has("v")) {
        console.log(`codemesh ${readVersion()}`);
        return;
    }
    if (!cmd || cmd === "help" || flags.has("help") || flags.has("h")) {
        printHelp();
        return;
    }
    if (cmd === "hook") {
        const sub = positionals[1];
        if (sub === "config") {
            const target = positionals[2] ?? "claude";
            const selfBin = `node ${join(dirname(fileURLToPath(import.meta.url)), "cli.js")} hook`;
            if (target === "agy") {
                console.log(JSON.stringify({
                    "codemesh-mvcc-read-ledger": {
                        PostToolUse: [
                            {
                                matcher: "read_file|view_file",
                                hooks: [{ type: "command", command: selfBin, timeout: 10 }],
                            },
                        ],
                    },
                }, null, 2));
            }
            else {
                console.log(JSON.stringify({
                    hooks: {
                        PreToolUse: [
                            { matcher: "Read|Bash", hooks: [{ type: "command", command: selfBin }] },
                        ],
                        PostToolUse: [
                            { matcher: "Read|Bash", hooks: [{ type: "command", command: selfBin }] },
                        ],
                        PreCompact: [
                            { matcher: "*", hooks: [{ type: "command", command: selfBin }] },
                        ],
                    },
                }, null, 2));
            }
            return;
        }
        // Read stdin JSON and always fail open (`{}` + exit 0)
        try {
            const raw = readFileSync(0, "utf-8").trim();
            if (!raw) {
                console.log("{}");
                return;
            }
            const payload = JSON.parse(raw);
            const payloadCwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : undefined;
            const hookRoot = process.env.CODEMESH_PROJECT_ROOT || payloadCwd || process.cwd();
            const dbPath = join(hookRoot, ".codemesh", "codemesh.db");
            if (!existsSync(dbPath)) {
                // Never block native Read to build a cold index; fail open immediately
                console.log("{}");
                return;
            }
            const hookEngine = new CodeMeshEngine({ projectRoot: hookRoot, dbPath });
            try {
                const resp = handleReadHook(hookEngine, payload, {
                    minLines: getInt(flags, "min-lines"),
                    maxDeltaBytes: getInt(flags, "max-bytes"),
                    cliBinPath: join(dirname(fileURLToPath(import.meta.url)), "cli.js"),
                });
                console.log(JSON.stringify(resp));
            }
            finally {
                hookEngine.close();
            }
        }
        catch {
            console.log("{}");
        }
        return;
    }
    if (cmd === "proxy") {
        const projectRoot = process.env.CODEMESH_PROJECT_ROOT || process.cwd();
        const provider = ((getStr(flags, "provider") ?? "anthropic").toLowerCase());
        if (provider !== "anthropic" && provider !== "openai") {
            throw new Error(`Invalid --provider "${provider}" (expected 'anthropic' or 'openai')`);
        }
        const defaultUpstream = provider === "openai" ? "https://api.openai.com" : "https://api.anthropic.com";
        const upstreamBaseUrl = getStr(flags, "upstream") ?? defaultUpstream;
        const port = getInt(flags, "port") ?? 0;
        const pricing = getStr(flags, "pricing");
        const proxyEngine = new CodeMeshEngine({ projectRoot });
        const proxy = createCodemeshProxyServer(proxyEngine, {
            upstreamBaseUrl,
            provider,
            sessionId: getStr(flags, "session"),
            autoSelect: !flags.has("no-auto-select"),
            autoSelectBudget: getInt(flags, "budget"),
            minCompressBytes: getInt(flags, "min-bytes"),
            pricing,
            port,
        });
        proxy
            .start()
            .then((running) => {
            const envVar = provider === "openai" ? "OPENAI_BASE_URL" : "ANTHROPIC_BASE_URL";
            console.log(JSON.stringify({
                status: "listening",
                provider,
                url: running.url,
                statsUrl: `${running.url}/_codemesh/stats`,
                envVar,
                upstreamBaseUrl,
            }));
            const shutdown = () => {
                running
                    .close()
                    .catch(() => undefined)
                    .finally(() => {
                    proxyEngine.close();
                    process.exit(0);
                });
            };
            process.once("SIGINT", shutdown);
            process.once("SIGTERM", shutdown);
        })
            .catch((err) => {
            proxyEngine.close();
            process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
            process.exit(1);
        });
        return;
    }
    const asJson = flags.has("json");
    const projectRoot = process.env.CODEMESH_PROJECT_ROOT || process.cwd();
    const engine = new CodeMeshEngine({ projectRoot });
    const emit = (data, formatted) => {
        console.log(asJson ? JSON.stringify(data) : formatted);
    };
    try {
        switch (cmd) {
            case "index":
            case "sync": {
                const force = flags.has("force");
                const res = engine.sync({
                    force,
                    includeGit: cmd === "index" ? true : undefined,
                    includePageRank: cmd === "index" ? true : undefined,
                });
                const text = `[tx:${res.txId}] ${res.changed ? "committed" : "up-to-date"} | scanned:${res.filesScanned} +${res.filesAdded} ~${res.filesModified} -${res.filesDeleted} | symbols:${res.symbolsIndexed} edges:${res.edgesCreated} | CAS hits:${res.casHits} misses:${res.casMisses} (${res.durationMs}ms)`;
                emit(res, text);
                break;
            }
            case "atlas": {
                const maxBytes = getInt(flags, "max-bytes");
                const out = engine.atlas({
                    path: positionals[1] ?? getStr(flags, "path"),
                    depth: getInt(flags, "depth"),
                    asOfTx: getInt(flags, "as-of-tx"),
                    sessionId: getStr(flags, "session"),
                    maxBytes,
                });
                emit(out, formatAtlas(out, maxBytes));
                break;
            }
            case "locate": {
                const batchQueries = flags.get("query") ?? [];
                const positionalQuery = positionals.slice(1).join(" ").trim();
                const queries = [...batchQueries, ...(positionalQuery ? [positionalQuery] : [])];
                if (queries.length === 0)
                    throw new Error("Usage: codemesh locate <query> | -q <q1> -q <q2>");
                const maxBytes = getInt(flags, "max-bytes");
                const out = engine.locate({
                    ...(queries.length === 1 ? { query: queries[0] } : { queries }),
                    path: getStr(flags, "path"),
                    kind: getStr(flags, "kind"),
                    limit: getInt(flags, "limit"),
                    includeReferences: !flags.has("no-refs"),
                    asOfTx: getInt(flags, "as-of-tx"),
                    sessionId: getStr(flags, "session"),
                    maxBytes,
                });
                emit(out, formatLocate(out, maxBytes));
                break;
            }
            case "outline": {
                const targets = positionals.slice(1);
                if (targets.length === 0)
                    throw new Error("Usage: codemesh outline <target...>");
                const maxBytes = getInt(flags, "max-bytes");
                const out = engine.outline({
                    targets,
                    sinceTx: getInt(flags, "since-tx"),
                    asOfTx: getInt(flags, "as-of-tx"),
                    sessionId: getStr(flags, "session"),
                    maxBytes,
                });
                emit(out, formatOutline(out, maxBytes));
                break;
            }
            case "graph": {
                const target = positionals[1];
                if (!target)
                    throw new Error("Usage: codemesh graph <target>");
                const maxBytes = getInt(flags, "max-bytes");
                const edgeTypes = flags.get("edge");
                const out = engine.graph({
                    target,
                    direction: getStr(flags, "direction") ?? "both",
                    depth: getInt(flags, "depth"),
                    edgeTypes,
                    ...(flags.has("include-tests") ? { includeTests: true } : {}),
                    ...(flags.has("expand-inferred") ? { expandInferred: true } : {}),
                    asOfTx: getInt(flags, "as-of-tx"),
                    sessionId: getStr(flags, "session"),
                    maxBytes,
                });
                emit(out, formatGraph(out, maxBytes));
                break;
            }
            case "investigate": {
                const flagTargets = flags.get("target") ?? [];
                const posTargets = positionals.slice(1);
                const targets = [...flagTargets, ...posTargets];
                if (targets.length === 0)
                    throw new Error("Usage: codemesh investigate <target...>");
                const budget = getInt(flags, "budget") ?? getInt(flags, "max-bytes") ?? 4096;
                const out = engine.investigate({
                    ...(targets.length === 1 ? { target: targets[0] } : { targets }),
                    intent: getStr(flags, "intent") ?? "modify",
                    budget,
                    depth: getInt(flags, "depth"),
                    includeSource: !flags.has("no-source"),
                    expandClass: flags.has("expand-class"),
                    asOfTx: getInt(flags, "as-of-tx"),
                    sessionId: getStr(flags, "session"),
                });
                emit(out, formatInvestigate(out, budget));
                break;
            }
            case "read": {
                const targets = positionals.slice(1);
                if (targets.length === 0)
                    throw new Error("Usage: codemesh read <target...> [--session ID]");
                const maxBytes = getInt(flags, "max-bytes") ?? getInt(flags, "budget") ?? 16384;
                const out = engine.read({
                    targets,
                    sessionId: getStr(flags, "session"),
                    asOfTx: getInt(flags, "as-of-tx"),
                    maxBytes,
                });
                emit(out, formatRead(out, maxBytes));
                break;
            }
            case "session": {
                const sub = positionals[1];
                if (sub === "record-read") {
                    const targets = positionals.slice(2);
                    const sessionId = getStr(flags, "session");
                    if (!sessionId || targets.length === 0) {
                        throw new Error("Usage: codemesh session record-read <target...> --session ID");
                    }
                    const out = engine.recordExternalRead({ targets, sessionId });
                    emit(out, formatRecordRead(out));
                }
                else if (sub === "clear") {
                    const sessionId = getStr(flags, "session") ?? positionals[2];
                    if (!sessionId)
                        throw new Error("Usage: codemesh session clear --session ID [--path P]");
                    engine.clearReadLedger(sessionId, getStr(flags, "path"));
                    emit({ cleared: true, sessionId }, `cleared read & investigate ledger for session:${sessionId}`);
                }
                else {
                    throw new Error(`Unknown session subcommand: ${sub ?? ""} (expected 'record-read' or 'clear')`);
                }
                break;
            }
            case "obs": {
                const sub = positionals[1];
                const sessionId = getStr(flags, "session");
                if (!sessionId)
                    throw new Error("Usage: codemesh obs <record|get|list> --session ID ...");
                if (sub === "record") {
                    const filePath = getStr(flags, "file");
                    const textArg = getStr(flags, "text");
                    let rawText;
                    if (filePath !== undefined) {
                        rawText = readFileSync(filePath, "utf-8");
                    }
                    else if (textArg !== undefined) {
                        rawText = textArg;
                    }
                    else {
                        rawText = readFileSync(0, "utf-8");
                    }
                    const rec = engine.recordObservation(sessionId, {
                        kind: getStr(flags, "kind"),
                        command: getStr(flags, "cmd"),
                        exitCode: getInt(flags, "exit"),
                        rawText,
                        maxSummaryBytes: getInt(flags, "max-bytes"),
                    });
                    const deltaPct = rec.rawBytes > 0 ? (1 - rec.summaryBytes / rec.rawBytes) * 100 : 0;
                    const savedPct = Number(deltaPct.toFixed(1));
                    const deltaLabel = deltaPct >= 0 ? `${deltaPct.toFixed(1)}% saved` : `+${Math.abs(deltaPct).toFixed(1)}% overhead`;
                    emit({
                        obsId: rec.obsId,
                        sessionId: rec.sessionId,
                        kind: rec.kind,
                        txId: rec.txId,
                        rawBytes: rec.rawBytes,
                        summaryBytes: rec.summaryBytes,
                        reductionPct: savedPct,
                        summaryText: rec.summaryText,
                        summaryJson: rec.summaryJson,
                    }, `${rec.summaryText}\n[archived ${rec.rawBytes}B -> ${rec.summaryBytes}B (${deltaLabel})]`);
                }
                else if (sub === "get") {
                    const obsId = positionals[2];
                    if (!obsId)
                        throw new Error("Usage: codemesh obs get <obsId> --session ID [--from-line N] [--max-lines N] [--grep STR]");
                    const slice = engine.getObservation(sessionId, obsId, {
                        lineStart: getInt(flags, "from-line") ?? 1,
                        maxLines: getInt(flags, "max-lines") ?? 200,
                        grep: getStr(flags, "grep"),
                    });
                    if (!slice)
                        throw new Error(`Observation "${obsId}" not found in session "${sessionId}".`);
                    const header = `[${slice.obsId} ${slice.kind} tx:${slice.txId} L${slice.lineStart}-${slice.lineEnd}/${slice.totalLines} raw:${slice.rawBytes}B${slice.hasMore ? " more" : ""}]`;
                    emit(slice, `${header}\n${slice.text}`);
                }
                else if (sub === "list") {
                    const list = engine.listObservations(sessionId, getInt(flags, "limit") ?? 50);
                    const text = list.length === 0
                        ? `no observations for session:${sessionId}`
                        : list
                            .map((o) => {
                            const deltaPct = o.rawBytes > 0 ? (1 - o.summaryBytes / o.rawBytes) * 100 : 0;
                            const badge = deltaPct >= 0 ? `-${deltaPct.toFixed(1)}%` : `+${Math.abs(deltaPct).toFixed(1)}%`;
                            return `${o.obsId} [tx:${o.txId}] ${o.kind} ${o.summaryJson.status} ${o.rawBytes}B->${o.summaryBytes}B (${badge})${o.command ? ` | ${o.command}` : ""}`;
                        })
                            .join("\n");
                    emit(list, text);
                }
                else {
                    throw new Error(`Unknown obs subcommand: ${sub ?? ""} (expected 'record', 'get', or 'list')`);
                }
                break;
            }
            case "context": {
                const sub = positionals[1];
                const sessionId = getStr(flags, "session");
                if (sub === "select") {
                    const task = getStr(flags, "task") ?? positionals.slice(2).join(" ").trim();
                    if (!task)
                        throw new Error("Usage: codemesh context select --task \"...\" [--session ID] [--budget N] [--since-tx N] [--no-diff]");
                    const budget = getInt(flags, "budget") ?? getInt(flags, "max-bytes");
                    const out = engine.selectContext({
                        task,
                        sessionId,
                        budget,
                        sinceTx: getInt(flags, "since-tx"),
                        includeDiff: !flags.has("no-diff"),
                    });
                    emit(out, formatSelectedContext(out, budget));
                    break;
                }
                if (sub === "should-compact") {
                    const currentTokens = getInt(flags, "current-tokens");
                    const epochTurns = getInt(flags, "epoch-turns");
                    if (currentTokens === undefined || epochTurns === undefined) {
                        throw new Error("Usage: codemesh context should-compact --session ID --current-tokens N --epoch-turns T [--provider anthropic_5m|anthropic_1h|openai] [--horizon N] [--remaining-turns N] [--epoch-base N] [--hard-limit N]");
                    }
                    let estCompacted = getInt(flags, "compacted-tokens");
                    if (estCompacted === undefined && sessionId) {
                        estCompacted = engine.context(sessionId).estimateCompactedTokens({
                            baseOverheadTokens: getInt(flags, "epoch-base") ?? 2500,
                        });
                    }
                    const decision = engine.evaluateCompaction({
                        currentTokens,
                        estimatedCompactedTokens: estCompacted ?? 10000,
                        epochTurns,
                        remainingTurns: getInt(flags, "remaining-turns"),
                    }, {
                        pricing: getStr(flags, "provider") ?? "anthropic_5m",
                        horizonTurns: getInt(flags, "horizon"),
                        hardTokenLimit: getInt(flags, "hard-limit"),
                        floorTokens: getInt(flags, "floor"),
                        minEpochTurns: getInt(flags, "min-turns"),
                        maxEpochTurns: getInt(flags, "max-turns"),
                    });
                    emit({ ...decision, estimatedCompactedTokens: estCompacted ?? 10000 }, `compact=${decision.shouldCompact} reason=${decision.reason} breakEven=${decision.breakEvenTokens} savings=${(decision.projectedSavingsRatio * 100).toFixed(1)}% (keep=${decision.keepCostUnits} vs compact=${decision.compactCostUnits})`);
                    break;
                }
                if (!sessionId)
                    throw new Error("Usage: codemesh context <init|add|done|focus|evict|checkpoint|build|select|should-compact> --session ID ...");
                const ctx = engine.context(sessionId);
                if (sub === "init") {
                    const taskPrompt = getStr(flags, "task") ?? positionals.slice(2).join(" ").trim();
                    if (!taskPrompt)
                        throw new Error("Usage: codemesh context init --session ID --task \"...\"");
                    const state = ctx.init({
                        taskPrompt,
                        systemRules: getStr(flags, "rules"),
                        l1Budget: getInt(flags, "l1-budget"),
                        l2Budget: getInt(flags, "l2-budget"),
                        l3Budget: getInt(flags, "l3-budget"),
                        force: flags.has("force"),
                    });
                    emit(state, `initialized context session:${state.sessionId} [tx:${state.checkpointTx}] budgets L1:${state.l1Budget}B L2:${state.l2Budget}B L3:${state.l3Budget}B`);
                }
                else if (sub === "add") {
                    const kind = getStr(flags, "kind");
                    const content = positionals.slice(2).join(" ").trim();
                    if (!kind || !["decision", "constraint", "subtask", "rejected"].includes(kind) || !content) {
                        throw new Error("Usage: codemesh context add --session ID --kind decision|constraint|subtask|rejected <content...>");
                    }
                    const entry = ctx.addEntry(kind, content);
                    emit(entry, `[#${entry.entryId} ${entry.kind} turn:${entry.createdTurn} tx:${entry.createdTx}] ${entry.content}`);
                }
                else if (sub === "done") {
                    const rawId = positionals[2];
                    const entryId = Number(rawId);
                    if (!rawId || !Number.isInteger(entryId)) {
                        throw new Error("Usage: codemesh context done --session ID <entryId> [--status done|superseded|active]");
                    }
                    const status = (getStr(flags, "status") ?? "done");
                    if (!["active", "done", "superseded"].includes(status)) {
                        throw new Error(`Invalid status "${status}" (expected active, done, or superseded)`);
                    }
                    const entry = ctx.completeEntry(entryId, status);
                    emit(entry, `[#${entry.entryId} ${entry.kind}:${entry.status} turn:${entry.updatedTurn}] ${entry.content}`);
                }
                else if (sub === "focus") {
                    const target = positionals[2];
                    if (!target)
                        throw new Error("Usage: codemesh context focus --session ID <target> [--pin]");
                    const item = ctx.focus(target, { pinned: flags.has("pin") ? true : undefined });
                    emit(item, `focused ${item.target} (${item.path}:L${item.lineStart}-${item.lineEnd} hash:${item.contentHash.slice(0, 8)}${item.pinned ? " PINNED" : ""}) turn:${item.lastUsedTurn}`);
                }
                else if (sub === "evict") {
                    const target = positionals[2];
                    if (!target)
                        throw new Error("Usage: codemesh context evict --session ID <target>");
                    const evicted = ctx.evict(target);
                    emit({ evicted, target, sessionId }, evicted ? `evicted ${target} from active working set` : `target not found: ${target}`);
                }
                else if (sub === "checkpoint") {
                    const res = ctx.checkpoint({
                        force: flags.has("force"),
                        interval: getInt(flags, "interval"),
                    });
                    emit(res, res.checkpointed
                        ? `checkpointed session:${sessionId} at turn:${res.checkpointTurn} tx:${res.checkpointTx} (${res.bytes}B)`
                        : `checkpoint skipped (last turn:${res.checkpointTurn} tx:${res.checkpointTx}, ${res.bytes}B)`);
                }
                else if (sub === "build") {
                    const built = ctx.build({
                        advanceTurn: flags.has("advance-turn"),
                        forceCheckpoint: flags.has("force-checkpoint"),
                        checkpointInterval: getInt(flags, "checkpoint-interval"),
                    });
                    emit(built, built.fullText);
                }
                else {
                    throw new Error(`Unknown context subcommand: ${sub ?? ""} (expected init, add, done, focus, evict, checkpoint, build, select, or should-compact)`);
                }
                break;
            }
            case "wrap": {
                const command = positionals.slice(1);
                if (command.length === 0)
                    throw new Error("Usage: codemesh wrap [--session ID] [--min-bytes N] -- <cmd...>");
                const sessionId = getStr(flags, "session") ?? process.env.CODEMESH_SESSION ?? "wrap-default";
                const res = runWrappedCommand(engine, {
                    command,
                    sessionId,
                    minBytes: getInt(flags, "min-bytes"),
                    maxSummaryBytes: getInt(flags, "max-bytes"),
                });
                if (asJson) {
                    console.log(JSON.stringify(res));
                }
                else {
                    process.stdout.write(res.output);
                    if (res.output && !res.output.endsWith("\n"))
                        process.stdout.write("\n");
                }
                process.exitCode = res.exitCode;
                break;
            }
            case "shim": {
                const sub = positionals[1];
                if (sub !== "install")
                    throw new Error("Usage: codemesh shim install [--dir PATH]");
                const home = process.env.HOME || "/tmp";
                const binDir = getStr(flags, "dir") ?? join(home, ".codemesh", "bin");
                const cliJsPath = join(dirname(fileURLToPath(import.meta.url)), "cli.js");
                const installed = installShims(binDir, cliJsPath);
                emit({ binDir, installed }, `installed ${installed.length} shims in ${binDir}\nAdd to PATH: export PATH="${binDir}:$PATH"`);
                break;
            }
            case "tx": {
                const sub = positionals[1] ?? "status";
                const maxBytes = getInt(flags, "max-bytes");
                if (sub === "status") {
                    const out = engine.txStatus(getStr(flags, "session"));
                    emit(out, formatTxStatus(out, maxBytes));
                }
                else if (sub === "diff") {
                    const out = engine.txDiff({
                        sinceTx: getInt(flags, "since-tx"),
                        toTx: getInt(flags, "to-tx"),
                        path: getStr(flags, "path"),
                        sessionId: getStr(flags, "session"),
                        includeBody: !flags.has("no-body"),
                    });
                    emit(out, formatTxDiff(out, maxBytes));
                }
                else {
                    throw new Error(`Unknown tx subcommand: ${sub} (expected 'status' or 'diff')`);
                }
                break;
            }
            case "memory": {
                const sub = positionals[1] ?? "list";
                const maxBytes = getInt(flags, "max-bytes");
                if (sub === "pin") {
                    const target = positionals[2];
                    const note = positionals.slice(3).join(" ").trim();
                    if (!target || !note)
                        throw new Error("Usage: codemesh memory pin <target> <note>");
                    const out = engine.pin({
                        target,
                        note,
                        status: getStr(flags, "status"),
                    });
                    emit(out, formatPinResult(out));
                }
                else if (sub === "list") {
                    const out = engine.notes({
                        target: getStr(flags, "target"),
                        path: getStr(flags, "path"),
                        asOfTx: getInt(flags, "as-of-tx"),
                    });
                    emit(out, formatNotesList(out, maxBytes));
                }
                else {
                    throw new Error(`Unknown memory subcommand: ${sub} (expected 'pin' or 'list')`);
                }
                break;
            }
            case "gc": {
                const keepTx = getInt(flags, "keep-tx") ?? 100;
                const res = engine.gc(keepTx);
                const text = `gc horizon=tx:${res.horizonTx} (sessionFloor=${res.activeSessionFloorTx ?? "none"}) | pruned files:${res.prunedFiles} symbols:${res.prunedSymbols} edges:${res.prunedEdges} cas:${res.prunedCasFiles} cache:${res.prunedCacheEntries}`;
                emit(res, text);
                break;
            }
            default:
                throw new Error(`Unknown command: ${cmd}. Run 'codemesh help' for usage.`);
        }
    }
    finally {
        engine.close();
    }
}
try {
    main();
}
catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
}
//# sourceMappingURL=cli.js.map