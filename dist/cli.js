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
import { CodeMeshEngine } from "./engine/index.js";
import { handleReadHook } from "./harness/read-hook.js";
import { formatAtlas, formatGraph, formatInvestigate, formatLocate, formatNotesList, formatOutline, formatPinResult, formatRead, formatRecordRead, formatTxDiff, formatTxStatus, } from "./format/compact-text.js";
function readVersion() {
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf-8"));
        return pkg.version ?? "2.4.0";
    }
    catch {
        return "2.4.0";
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
  codemesh tx status [--session ID] [--json]            Show MVCC HEAD, sessions, and tx log
  codemesh tx diff [--since-tx N] [--to-tx N] [--path P] [--no-body] [--session ID] [--json]
                                                        Exact MVCC structural diff (modified vs moved)
  codemesh memory pin <target> <note> [--status verified|hypothesis] [--json]
                                                        Pin hash-bound invariant to file or symbol
  codemesh memory list [--path P] [--target T] [--as-of-tx N] [--json]
                                                        List pinned notes with MVCC freshness
  codemesh hook [--min-lines N]                         Zero-turn MVCC Read-ledger hook (Claude Code & Antigravity stdin JSON)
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
        "expand-class",
        "include-tests",
        "expand-inferred",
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
    if (!cmd || cmd === "help" || flags.has("help") || flags.has("h")) {
        printHelp();
        return;
    }
    if (cmd === "version" || flags.has("version") || flags.has("v")) {
        console.log(`codemesh ${readVersion()}`);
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
                            { matcher: "Read", hooks: [{ type: "command", command: selfBin }] },
                        ],
                        PostToolUse: [
                            { matcher: "Read", hooks: [{ type: "command", command: selfBin }] },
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