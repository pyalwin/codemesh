/**
 * Zero-Overhead MVCC Read-Ledger Harness Hook for Claude Code and Antigravity (`agy`/App/IDE).
 *
 * Sits transparently behind native `Read` / `read_file` with ZERO MCP tool schema tokens
 * and ZERO extra navigation turns:
 *   1. First read of a file/range passes through verbatim and is recorded in `read_ledger`
 *      at `(session_id, path, line_start, line_end, tx_id, file_hash)`.
 *   2. Repeated read of an unchanged span (`>= minLines`) returns a ~150B `[UNCHANGED]` notice
 *      instead of dumping 500-2,000 duplicate lines into context.
 *   3. Post-edit re-read of a previously read file computes the exact MVCC structural delta
 *      (`tx diff` with bounded inline `bodyPreview`) and delivers only the modified symbols +
 *      shift summary instead of re-reading the whole file.
 *   4. `PreCompact` clears the session ledger so post-compaction reads are never falsely
 *      marked as already in context; an immediate retry valve prevents deadlocks.
 *   5. Always fails open (`{}`) on non-indexed files, tiny reads, large refactors, or errors.
 */
import { isAbsolute, relative, resolve } from "node:path";
import { formatTxDiff } from "../format/compact-text.js";
import { extractShellReadTarget, isWrappableCommand } from "./cmd-wrap.js";
function asObj(v) {
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}
function asStr(v) {
    return typeof v === "string" && v.length > 0 ? v : undefined;
}
function asPosInt(v) {
    return typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined;
}
export function normalizeHookEvent(raw) {
    const obj = asObj(raw);
    if (!obj)
        return null;
    // 1. Claude Code payload (`hook_event_name`, `session_id`, `tool_name`, `tool_input`)
    if (typeof obj.hook_event_name === "string") {
        const ev = obj.hook_event_name;
        const sessionId = asStr(obj.session_id) ?? "claude-default";
        const cwd = asStr(obj.cwd);
        const toolName = asStr(obj.tool_name);
        const toolInput = asObj(obj.tool_input);
        const toolResp = asObj(obj.tool_response);
        const respFile = asObj(toolResp?.file);
        const rawPath = asStr(respFile?.filePath) ?? asStr(toolInput?.file_path);
        const command = asStr(toolInput?.command);
        const offset = asPosInt(toolInput?.offset);
        const limit = asPosInt(toolInput?.limit);
        const reqStart = offset ?? 1;
        const reqEnd = limit ? reqStart + limit - 1 : undefined;
        const respStart = asPosInt(respFile?.startLine);
        const respNum = asPosInt(respFile?.numLines);
        const actualStart = respStart;
        const actualEnd = respStart && respNum ? respStart + respNum - 1 : undefined;
        const normEv = ev === "PreToolUse" || ev === "PostToolUse" || ev === "PreCompact" ? ev : "other";
        return {
            protocol: "claude",
            event: normEv,
            sessionId,
            cwd,
            toolName,
            rawPath,
            command,
            reqStart,
            reqEnd,
            actualStart,
            actualEnd,
        };
    }
    // 2. Antigravity payload (`hookEventName`, `conversationId`, `toolCall: { name, args }`)
    if (typeof obj.hookEventName === "string") {
        const ev = obj.hookEventName;
        const sessionId = asStr(obj.conversationId) ?? "agy-default";
        const cwd = asStr(obj.cwd);
        const toolCall = asObj(obj.toolCall);
        const toolName = asStr(toolCall?.name);
        const args = asObj(toolCall?.args);
        const rawPath = asStr(args?.Path) ?? asStr(args?.AbsolutePath) ?? asStr(args?.file_path);
        const reqStart = asPosInt(args?.StartLine) ?? 1;
        const reqEnd = asPosInt(args?.EndLine);
        const normEv = ev === "PreToolUse" || ev === "PostToolUse" ? ev : "other";
        return {
            protocol: "agy",
            event: normEv,
            sessionId,
            cwd,
            toolName,
            rawPath,
            reqStart,
            reqEnd,
        };
    }
    return null;
}
function toRelPath(projectRoot, rawPath) {
    const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(projectRoot, rawPath);
    const rel = relative(resolve(projectRoot), abs).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
        return null;
    return rel;
}
function findCoveringEntry(ledger, path, start, end) {
    // Prefer the newest entry whose span covers [start, end]
    const matching = ledger
        .filter((e) => e.path === path && e.lineStart <= start && e.lineEnd >= end)
        .sort((a, b) => b.txId - a.txId || (b.lineEnd - b.lineStart) - (a.lineEnd - a.lineStart));
    return matching[0] ?? null;
}
function findLatestFileEntry(ledger, path) {
    const matching = ledger.filter((e) => e.path === path).sort((a, b) => b.txId - a.txId);
    return matching[0] ?? null;
}
function getRetryMarker(engine, sessionId) {
    const row = engine.store.db
        .prepare("SELECT payload FROM view_cache WHERE cache_key = ?")
        .get(`hook_retry:${sessionId}`);
    return row?.payload ?? null;
}
function setRetryMarker(engine, sessionId, txId, key) {
    if (!key) {
        engine.store.db.prepare("DELETE FROM view_cache WHERE cache_key = ?").run(`hook_retry:${sessionId}`);
        return;
    }
    engine.store.db
        .prepare("INSERT OR REPLACE INTO view_cache (cache_key, tx_id, payload, created_at) VALUES (?, ?, ?, ?)")
        .run(`hook_retry:${sessionId}`, txId, key, new Date().toISOString());
}
function buildCompactDeltaMessage(engine, relPath, prevEntry, headTx, requestedLines, maxDeltaBytes) {
    if (prevEntry.txId >= headTx)
        return null;
    const diff = engine.txDiff({
        sinceTx: prevEntry.txId,
        toTx: headTx,
        path: relPath,
        includeBody: true,
    });
    const changed = diff.symbols.filter((s) => s.status === "modified" || s.status === "added");
    const deleted = diff.symbols.filter((s) => s.status === "deleted");
    const movedCount = diff.summary.moved;
    // Fail open for large refactors or when any modified/added symbol lacked an inline bodyPreview
    if (changed.length > 5)
        return null;
    if (changed.some((s) => !s.bodyPreview))
        return null;
    const deltaLines = changed.reduce((sum, s) => sum + (s.bodyPreview ? s.bodyPreview.split("\n").length : 0), 0);
    if (deltaLines > Math.max(15, Math.floor(requestedLines * 0.45)))
        return null;
    // If file bytes changed (e.g. imports/top-level comments) but zero symbols were added/modified/deleted,
    // only intercept if moved symbols exist or file edit was tiny; otherwise pass through to avoid hiding module-level edits.
    if (changed.length === 0 && deleted.length === 0 && movedCount === 0)
        return null;
    const body = formatTxDiff(diff, maxDeltaBytes);
    if (Buffer.byteLength(body, "utf-8") > maxDeltaBytes)
        return null;
    return (`[codemesh mvcc] DELTA for ${relPath} (you already read L${prevEntry.lineStart}-${prevEntry.lineEnd} at tx:${prevEntry.txId}; ` +
        `showing only changed symbols instead of re-reading ${requestedLines} lines):\n${body}`);
}
/**
 * Evaluate a single hook invocation against the MVCC read ledger.
 * Returns the JSON object to print to stdout (`{}` means transparent pass-through).
 */
export function handleReadHook(engine, rawEvent, options = {}) {
    const minLines = options.minLines ?? 25;
    const maxDeltaBytes = options.maxDeltaBytes ?? 4096;
    const ev = normalizeHookEvent(rawEvent);
    if (!ev)
        return {};
    // Compaction clears session ledger so post-compaction reads are never falsely deduplicated
    if (ev.event === "PreCompact") {
        engine.clearReadLedger(ev.sessionId);
        setRetryMarker(engine, ev.sessionId, engine.store.getHeadTx(), null);
        return {};
    }
    // Transparent Bash test-command wrapping & external shell-read ledger registration (Claude Code)
    if (ev.protocol === "claude" && ev.toolName === "Bash" && ev.command) {
        if (ev.event === "PreToolUse" && options.cliBinPath && isWrappableCommand(ev.command)) {
            const safeBin = options.cliBinPath.replace(/'/g, "'\\''");
            const safeSid = ev.sessionId.replace(/[^A-Za-z0-9_.:-]/g, "_");
            return {
                hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "allow",
                    updatedInput: {
                        command: `node '${safeBin}' wrap --session ${safeSid} -- ${ev.command}`,
                    },
                },
            };
        }
        if (ev.event === "PostToolUse") {
            const readTarget = extractShellReadTarget(ev.command);
            if (readTarget) {
                const rel = toRelPath(engine.projectRoot, readTarget.path);
                if (rel) {
                    const headTx = engine.syncEngine.ensureSynced();
                    const txFile = engine.store.getFile(rel, headTx);
                    if (txFile) {
                        engine.touchSession(ev.sessionId, headTx);
                        const s = Math.max(1, Math.min(txFile.lineCount, readTarget.lineStart ?? 1));
                        const e = Math.min(txFile.lineCount, Math.max(s, readTarget.lineEnd ?? txFile.lineCount));
                        engine.recordRead({
                            sessionId: ev.sessionId,
                            path: rel,
                            lineStart: s,
                            lineEnd: e,
                            txId: headTx,
                            bodyHash: txFile.fileHash,
                        });
                    }
                }
            }
            return {};
        }
        return {};
    }
    // Only inspect native file-read tools (`Read` in Claude Code, `read_file` in Antigravity)
    const isReadTool = (ev.protocol === "claude" && ev.toolName === "Read") ||
        (ev.protocol === "agy" && (ev.toolName === "read_file" || ev.toolName === "view_file"));
    if (!isReadTool || !ev.rawPath)
        return {};
    const relPath = toRelPath(engine.projectRoot, ev.rawPath);
    if (!relPath)
        return {};
    const headTx = engine.syncEngine.ensureSynced();
    const txFile = engine.store.getFile(relPath, headTx);
    if (!txFile)
        return {}; // non-indexed file (e.g. JSON, Markdown, config) -> pass through
    engine.touchSession(ev.sessionId, headTx);
    const effStart = Math.max(1, ev.actualStart ?? ev.reqStart ?? 1);
    const effEnd = Math.min(txFile.lineCount, ev.actualEnd ?? ev.reqEnd ?? txFile.lineCount);
    const spanLines = Math.max(0, effEnd - effStart + 1);
    // ── CLAUDE CODE: Intercept on PreToolUse, Record on PostToolUse ──
    if (ev.protocol === "claude") {
        if (ev.event === "PostToolUse") {
            engine.recordRead({
                sessionId: ev.sessionId,
                path: relPath,
                lineStart: effStart,
                lineEnd: effEnd,
                txId: headTx,
                bodyHash: txFile.fileHash,
            });
            setRetryMarker(engine, ev.sessionId, headTx, null);
            return {};
        }
        if (ev.event === "PreToolUse") {
            if (spanLines < minLines)
                return {};
            const retryKey = `${relPath}:${effStart}-${effEnd}@${txFile.fileHash}`;
            if (getRetryMarker(engine, ev.sessionId) === retryKey) {
                // Agent explicitly insisted on re-reading after a notice -> allow through once
                setRetryMarker(engine, ev.sessionId, headTx, null);
                return {};
            }
            const ledger = engine.getReadLedger(ev.sessionId);
            const covering = findCoveringEntry(ledger, relPath, effStart, effEnd);
            // Case A: Exact unchanged repeat read
            if (covering && covering.bodyHash === txFile.fileHash) {
                setRetryMarker(engine, ev.sessionId, headTx, retryKey);
                const reason = `[codemesh mvcc tx:${headTx}] UNCHANGED: ${relPath}:L${effStart}-${effEnd} (${spanLines} lines) ` +
                    `is byte-identical to your earlier read at tx:${covering.txId} (L${covering.lineStart}-${covering.lineEnd}) in this session. ` +
                    `Reuse it from your context instead of re-reading (retry the exact Read call if you genuinely need it refreshed).`;
                return {
                    hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: reason,
                    },
                };
            }
            // Case B: Post-edit re-read of a previously read file -> compact MVCC symbol delta
            const prev = covering ?? findLatestFileEntry(ledger, relPath);
            if (prev &&
                prev.bodyHash !== txFile.fileHash &&
                prev.lineStart <= effStart &&
                prev.lineEnd >= Math.min(effEnd, prev.lineEnd) &&
                prev.lineEnd - prev.lineStart + 1 >= Math.floor(spanLines * 0.8)) {
                const deltaMsg = buildCompactDeltaMessage(engine, relPath, prev, headTx, spanLines, maxDeltaBytes);
                if (deltaMsg) {
                    // Advance ledger to headTx since the agent now has the complete delta
                    engine.recordRead({
                        sessionId: ev.sessionId,
                        path: relPath,
                        lineStart: effStart,
                        lineEnd: effEnd,
                        txId: headTx,
                        bodyHash: txFile.fileHash,
                    });
                    setRetryMarker(engine, ev.sessionId, headTx, retryKey);
                    return {
                        hookSpecificOutput: {
                            hookEventName: "PreToolUse",
                            permissionDecision: "deny",
                            permissionDecisionReason: deltaMsg,
                        },
                    };
                }
            }
        }
        return {};
    }
    // ── ANTIGRAVITY (`agy` / App / IDE): Seamless `PostToolUse` `overwriteResult` (0 extra turns, 0 deny friction!) ──
    if (ev.protocol === "agy" && ev.event === "PostToolUse") {
        const ledger = engine.getReadLedger(ev.sessionId);
        const covering = findCoveringEntry(ledger, relPath, effStart, effEnd);
        if (spanLines >= minLines) {
            // Case A: Exact unchanged repeat read -> replace bulky tool output with crisp 1-line MVCC notice
            if (covering && covering.bodyHash === txFile.fileHash) {
                return {
                    overwriteResult: `[codemesh mvcc tx:${headTx}] UNCHANGED: ${relPath}:L${effStart}-${effEnd} (${spanLines} lines) ` +
                        `is byte-identical to your earlier read at tx:${covering.txId} (L${covering.lineStart}-${covering.lineEnd}) in this session. ` +
                        `Use your existing context directly.`,
                };
            }
            // Case B: Post-edit re-read -> replace full file dump with compact MVCC delta + inline changed symbol bodies
            const prev = covering ?? findLatestFileEntry(ledger, relPath);
            if (prev &&
                prev.bodyHash !== txFile.fileHash &&
                prev.lineStart <= effStart &&
                prev.lineEnd - prev.lineStart + 1 >= Math.floor(spanLines * 0.8)) {
                const deltaMsg = buildCompactDeltaMessage(engine, relPath, prev, headTx, spanLines, maxDeltaBytes);
                if (deltaMsg) {
                    engine.recordRead({
                        sessionId: ev.sessionId,
                        path: relPath,
                        lineStart: effStart,
                        lineEnd: effEnd,
                        txId: headTx,
                        bodyHash: txFile.fileHash,
                    });
                    return { overwriteResult: deltaMsg };
                }
            }
        }
        // First read or large-refactor pass-through: record exact read span in MVCC ledger
        engine.recordRead({
            sessionId: ev.sessionId,
            path: relPath,
            lineStart: effStart,
            lineEnd: effEnd,
            txId: headTx,
            bodyHash: txFile.fileHash,
        });
        return {};
    }
    return {};
}
//# sourceMappingURL=read-hook.js.map