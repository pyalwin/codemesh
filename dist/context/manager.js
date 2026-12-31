/**
 * Three-layer, prefix-cache-safe Context Manager (v2.5).
 *
 * Keeps cumulative LLM context bounded without sacrificing exact source fidelity
 * or busting prompt-prefix caching:
 *   - Layer 1 (Frozen, ~4K default): verbatim task prompt + rules + initial repo atlas.
 *   - Layer 2 (Checkpointed, ~4K default): consolidated decisions, constraints,
 *     progress, rejected approaches, evicted source pointers, and obs index — updated
 *     only at checkpoint boundaries so `sha256(L1 + L2)` stays byte-identical between turns.
 *   - Layer 3 (Active window, ~24K default): uncheckpointed deltas, live MVCC `tx diff`,
 *     compressed recent observations (`obs-XXXX`), and verbatim numbered source lines for
 *     active `working_set` items (auto-evicting non-pinned LRU overflow).
 *
 * Zero LLM calls: 100% deterministic compression and reconstruction.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { formatAtlas, formatTxDiff } from "../format/compact-text.js";
import { queryAtlas } from "../query/atlas.js";
import { resolveGraphTarget } from "../query/graph.js";
import { parseReadSpec } from "../query/read.js";
import { queryTxDiff } from "../query/tx.js";
import { compressObservation } from "./compressor.js";
export const DEFAULT_L1_BUDGET = 4096;
export const DEFAULT_L2_BUDGET = 4096;
export const DEFAULT_L3_BUDGET = 24576;
export const DEFAULT_CHECKPOINT_INTERVAL = 6;
function utf8Bytes(s) {
    return Buffer.byteLength(s, "utf-8");
}
function sha256(s) {
    return createHash("sha256").update(s, "utf-8").digest("hex");
}
function truncateLinesToBudget(lines, maxBytes, trailer) {
    const full = lines.join("\n");
    if (utf8Bytes(full) <= maxBytes)
        return { text: full, truncated: false };
    const trailerBytes = trailer ? utf8Bytes(trailer) + 1 : 0;
    const limit = Math.max(64, maxBytes - trailerBytes);
    const kept = [];
    let used = 0;
    for (const line of lines) {
        const b = utf8Bytes(line) + 1;
        if (used + b > limit) {
            if (trailer)
                kept.push(trailer);
            return { text: kept.join("\n"), truncated: true };
        }
        kept.push(line);
        used += b;
    }
    return { text: kept.join("\n"), truncated: false };
}
function clipAtlasToBudget(atlas, maxBytes) {
    if (!atlas || maxBytes <= 128)
        return "";
    if (utf8Bytes(atlas) <= maxBytes)
        return atlas;
    return truncateLinesToBudget(atlas.split(/\r?\n/), maxBytes, "... [atlas clipped to L1 budget]").text;
}
function buildLayer1Text(state) {
    const parts = ["[L1: frozen task & repository anchor]", "", "## Task", state.taskPrompt];
    if (state.systemRules.trim()) {
        parts.push("", "## Rules", state.systemRules.trim());
    }
    if (state.atlasSnapshot.trim()) {
        parts.push("", "## Repository Atlas (init snapshot)", state.atlasSnapshot.trim());
    }
    return parts.join("\n");
}
function buildLayer2Text(state) {
    if (!state.checkpointText.trim())
        return "";
    return `[L2: checkpoint turn=${state.checkpointTurn} tx:${state.checkpointTx}]\n${state.checkpointText.trim()}`;
}
export class ContextManager {
    filesystemOnly;
    sessionId;
    store;
    sync;
    projectRoot;
    constructor(store, sync, projectRoot, sessionId, filesystemOnly = false) {
        this.filesystemOnly = filesystemOnly;
        this.store = store;
        this.sync = sync;
        this.projectRoot = projectRoot;
        this.sessionId = sessionId;
    }
    requireState() {
        const state = this.store.getContextState(this.sessionId);
        if (!state) {
            throw new Error(`Context session "${this.sessionId}" is not initialized. Run 'codemesh context init --session ${this.sessionId} --task "..."' first.`);
        }
        return state;
    }
    getState() {
        return this.store.getContextState(this.sessionId);
    }
    init(opts) {
        const existing = this.store.getContextState(this.sessionId);
        if (existing && !opts.force)
            return existing;
        const l1Budget = Math.max(512, opts.l1Budget ?? DEFAULT_L1_BUDGET);
        const l2Budget = Math.max(512, opts.l2Budget ?? DEFAULT_L2_BUDGET);
        const l3Budget = Math.max(1024, opts.l3Budget ?? DEFAULT_L3_BUDGET);
        const txId = this.filesystemOnly ? 0 : this.sync.ensureSynced();
        const taskPrompt = opts.taskPrompt;
        const systemRules = (opts.systemRules ?? "").trim();
        // Reserve room for headers, verbatim task prompt, and rules — never truncate taskPrompt.
        const baseText = buildLayer1Text({
            sessionId: this.sessionId,
            taskPrompt,
            systemRules,
            atlasSnapshot: "",
            checkpointText: "",
            checkpointTurn: 0,
            checkpointTx: txId,
            turnCount: 0,
            l1Budget,
            l2Budget,
            l3Budget,
            updatedAt: "",
        });
        const atlasBudget = l1Budget - utf8Bytes(baseText) - 40;
        let atlasSnapshot = "";
        if (!this.filesystemOnly && atlasBudget >= 200) {
            if (opts.atlasSnapshot !== undefined) {
                atlasSnapshot = clipAtlasToBudget(opts.atlasSnapshot.trim(), atlasBudget);
            }
            else {
                const atlas = queryAtlas(this.store, this.sync, { depth: 2 });
                atlasSnapshot = clipAtlasToBudget(formatAtlas(atlas, Math.min(2048, atlasBudget)), atlasBudget);
            }
        }
        return this.store.upsertContextState({
            sessionId: this.sessionId,
            taskPrompt,
            systemRules,
            atlasSnapshot,
            checkpointText: "",
            checkpointTurn: 0,
            checkpointTx: txId,
            turnCount: 0,
            l1Budget,
            l2Budget,
            l3Budget,
        });
    }
    addEntry(kind, content) {
        this.requireState();
        const clean = content.trim();
        if (!clean)
            throw new Error("Context entry content cannot be empty.");
        const turn = this.store.incrementContextTurn(this.sessionId);
        const txId = this.store.getHeadTx();
        return this.store.insertContextEntry({
            sessionId: this.sessionId,
            kind,
            content: clean,
            status: "active",
            createdTurn: turn,
            createdTx: txId,
        });
    }
    completeEntry(entryId, status = "done") {
        this.requireState();
        const turn = this.store.incrementContextTurn(this.sessionId);
        const updated = this.store.updateContextEntryStatus(this.sessionId, entryId, status, turn);
        if (!updated) {
            throw new Error(`Context entry #${entryId} not found in session "${this.sessionId}".`);
        }
        return updated;
    }
    recordObservation(input) {
        const compressed = compressObservation({
            rawText: input.rawText,
            kind: input.kind,
            command: input.command,
            exitCode: input.exitCode,
            maxSummaryBytes: input.maxSummaryBytes,
        });
        const txId = this.store.getHeadTx();
        if (this.store.getContextState(this.sessionId)) {
            this.store.incrementContextTurn(this.sessionId);
        }
        return this.store.insertObservation({
            sessionId: this.sessionId,
            txId,
            kind: compressed.kind,
            command: input.command ?? null,
            rawText: input.rawText,
            summaryText: compressed.summaryText,
            summaryJson: compressed.summaryJson,
        });
    }
    getObservation(obsId, opts) {
        return this.store.getObservationSlice(this.sessionId, obsId, opts?.lineStart, opts?.maxLines, opts?.grep);
    }
    listObservations(limit = 50) {
        return this.store.listObservations(this.sessionId, limit);
    }
    focus(target, opts) {
        this.requireState();
        const cleanTarget = target.trim();
        if (!cleanTarget)
            throw new Error("focus target cannot be empty.");
        const spec = parseReadSpec(cleanTarget);
        const txId = this.filesystemOnly ? 0 :
            spec.lineStart !== undefined
                ? this.sync.ensureFreshForPaths([spec.path])
                : this.sync.ensureSynced();
        let resolvedPath;
        let symbolId = null;
        let lineStart;
        let lineEnd;
        let contentHash;
        if (this.filesystemOnly) {
            if (spec.symbolFilter)
                throw new Error("Filesystem mode requires file or line ranges");
            const disk = realpathSync(join(this.projectRoot, spec.path));
            const rel = relative(realpathSync(this.projectRoot), disk);
            if (!rel || rel.startsWith("..") || isAbsolute(rel))
                throw new Error("Outside project");
            resolvedPath = rel;
            const lines = readFileSync(disk, "utf8").split(/\r?\n/);
            lineStart = Math.min(lines.length, spec.lineStart ?? 1);
            lineEnd = Math.min(lines.length, spec.lineEnd ?? lines.length);
            contentHash = sha256(lines.slice(lineStart - 1, lineEnd).join("\n"));
        }
        else if (spec.lineStart !== undefined) {
            const file = this.store.getFile(spec.path, txId);
            if (!file)
                throw new Error(`File not found in index: ${spec.path}`);
            resolvedPath = file.path;
            const diskPath = join(this.projectRoot, resolvedPath);
            if (!existsSync(diskPath))
                throw new Error(`File missing on disk: ${resolvedPath}`);
            const allLines = readFileSync(diskPath, "utf-8").split(/\r?\n/);
            lineStart = Math.max(1, Math.min(allLines.length, spec.lineStart));
            lineEnd = Math.max(lineStart, Math.min(allLines.length, spec.lineEnd ?? spec.lineStart));
            contentHash = sha256(allLines.slice(lineStart - 1, lineEnd).join("\n"));
        }
        else {
            const res = resolveGraphTarget(this.store, cleanTarget, txId);
            if (res.kind === "not_found") {
                throw new Error(`Target not found: ${cleanTarget}`);
            }
            if (res.kind === "ambiguous") {
                const list = res.candidates.slice(0, 5).map((c) => `${c.path}:${c.name}`).join(", ");
                throw new Error(`Ambiguous target "${cleanTarget}". Candidates: ${list}`);
            }
            if (res.kind === "symbol") {
                resolvedPath = res.sym.path;
                symbolId = res.sym.id;
                lineStart = res.sym.lineStart;
                lineEnd = res.sym.lineEnd;
                contentHash = res.sym.bodyHash;
            }
            else {
                resolvedPath = res.file.path;
                lineStart = 1;
                lineEnd = Math.max(1, res.file.lineCount);
                contentHash = res.file.fileHash;
            }
        }
        const existing = this.store.getWorkingSetItem(this.sessionId, cleanTarget);
        const turn = this.store.incrementContextTurn(this.sessionId);
        return this.store.upsertWorkingSetItem({
            sessionId: this.sessionId,
            target: cleanTarget,
            path: resolvedPath,
            symbolId,
            lineStart,
            lineEnd,
            contentHash,
            pinned: opts?.pinned ?? existing?.pinned ?? false,
            state: "active",
            addedTurn: existing?.addedTurn ?? turn,
            lastUsedTurn: turn,
            evictedTurn: null,
            evictedTx: null,
            addedTx: txId,
        });
    }
    evict(target) {
        this.requireState();
        const cleanTarget = target.trim();
        const existing = this.store.getWorkingSetItem(this.sessionId, cleanTarget);
        if (!existing)
            return false;
        const turn = this.store.incrementContextTurn(this.sessionId);
        const txId = this.store.getHeadTx();
        return this.store.markWorkingSetEvicted(this.sessionId, cleanTarget, turn, txId);
    }
    checkItemFreshness(item, txId) {
        const diskPath = join(this.projectRoot, item.path);
        if (!existsSync(diskPath)) {
            return { stale: true, deleted: true };
        }
        if (item.symbolId) {
            const sym = this.store.getSymbolById(item.symbolId, txId);
            if (!sym)
                return { stale: true, deleted: true };
            return {
                stale: sym.bodyHash !== item.contentHash,
                deleted: false,
                currentHash: sym.bodyHash,
                currentLineStart: sym.lineStart,
                currentLineEnd: sym.lineEnd,
            };
        }
        if (this.filesystemOnly) {
            const lines = readFileSync(diskPath, "utf8").split(/\r?\n/);
            const end = parseReadSpec(item.target).lineStart ? item.lineEnd : lines.length;
            const hash = sha256(lines.slice(item.lineStart - 1, end).join("\n"));
            return { stale: hash !== item.contentHash, deleted: false, currentHash: hash, currentLineEnd: end };
        }
        const file = this.store.getFile(item.path, txId);
        if (!file)
            return { stale: true, deleted: true };
        if (parseReadSpec(item.target).lineStart === undefined) {
            return { stale: file.fileHash !== item.contentHash, deleted: false, currentHash: file.fileHash, currentLineEnd: file.lineCount };
        }
        const allLines = readFileSync(diskPath, "utf-8").split(/\r?\n/);
        const sliceText = allLines.slice(item.lineStart - 1, Math.min(allLines.length, item.lineEnd)).join("\n");
        const hash = sha256(sliceText);
        return { stale: hash !== item.contentHash, deleted: false, currentHash: hash };
    }
    checkpoint(opts) {
        const state = this.requireState();
        const interval = opts?.interval ?? DEFAULT_CHECKPOINT_INTERVAL;
        const uncheckpointedTurns = state.turnCount - state.checkpointTurn;
        const shouldRun = Boolean(opts?.force) || (uncheckpointedTurns >= interval && state.turnCount > state.checkpointTurn);
        if (!shouldRun) {
            return {
                checkpointed: false,
                checkpointTurn: state.checkpointTurn,
                checkpointTx: state.checkpointTx,
                checkpointText: state.checkpointText,
                bytes: utf8Bytes(state.checkpointText),
            };
        }
        const txId = this.filesystemOnly ? 0 : this.sync.ensureSynced();
        const entries = this.store.listContextEntries(this.sessionId);
        const evicted = this.store.listWorkingSet(this.sessionId, "evicted");
        const observations = this.store.listObservations(this.sessionId, 20);
        const decisions = entries.filter((e) => e.kind === "decision" && e.status === "active");
        const constraints = entries.filter((e) => e.kind === "constraint" && e.status === "active");
        const activeSubtasks = entries.filter((e) => e.kind === "subtask" && e.status === "active");
        const doneSubtasks = entries.filter((e) => e.kind === "subtask" && e.status === "done");
        const rejected = entries.filter((e) => e.kind === "rejected" && e.status === "active");
        const lines = [];
        if (constraints.length > 0) {
            lines.push("## Constraints");
            for (const e of constraints)
                lines.push(`- [#${e.entryId}] ${e.content}`);
        }
        const constraintBytes = utf8Bytes(lines.join("\n"));
        if (decisions.length > 0) {
            lines.push("## Decisions");
            for (const e of decisions)
                lines.push(`- [#${e.entryId}] ${e.content}`);
        }
        if (activeSubtasks.length > 0 || doneSubtasks.length > 0) {
            lines.push("## Subtasks");
            for (const e of activeSubtasks)
                lines.push(`- [todo #${e.entryId}] ${e.content}`);
            for (const e of doneSubtasks.slice(-12))
                lines.push(`- [done #${e.entryId}] ${e.content}`);
            if (doneSubtasks.length > 12)
                lines.push(`- ... +${doneSubtasks.length - 12} earlier completed subtasks`);
        }
        if (rejected.length > 0) {
            lines.push("## Rejected Approaches");
            for (const e of rejected)
                lines.push(`- [#${e.entryId}] ${e.content}`);
        }
        if (evicted.length > 0) {
            lines.push("## Evicted References");
            for (const item of evicted) {
                lines.push(`- ${item.target} (${item.path}:L${item.lineStart}-${item.lineEnd} hash:${item.contentHash.slice(0, 8)})`);
            }
        }
        if (observations.length > 0) {
            lines.push("## Archived Observations");
            for (const o of observations) {
                const counts = [
                    o.summaryJson.passed !== undefined ? `pass:${o.summaryJson.passed}` : "",
                    o.summaryJson.failed !== undefined ? `fail:${o.summaryJson.failed}` : "",
                    o.summaryJson.errors !== undefined ? `err:${o.summaryJson.errors}` : "",
                ]
                    .filter(Boolean)
                    .join(" ");
                const meta = counts ? ` (${counts})` : "";
                lines.push(`- ${o.obsId} ${o.kind} ${o.summaryJson.status}${meta} [${o.rawBytes}B]`);
            }
        }
        // Account for the L2 header line inside l2Budget.
        const headerReserve = utf8Bytes(`[L2: checkpoint turn=${state.turnCount} tx:${txId}]\n`);
        const bodyBudget = Math.max(256, state.l2Budget - headerReserve);
        const trailer = "... [checkpoint trimmed to L2 budget]";
        if (constraintBytes && constraintBytes + utf8Bytes(trailer) + 2 > bodyBudget) {
            throw new Error("Active constraints exceed checkpoint budget. Increase L2 or consolidate constraints.");
        }
        const body = truncateLinesToBudget(lines, bodyBudget, trailer).text;
        this.store.updateContextCheckpoint(this.sessionId, body, state.turnCount, txId);
        return {
            checkpointed: true,
            checkpointTurn: state.turnCount,
            checkpointTx: txId,
            checkpointText: body,
            bytes: utf8Bytes(body),
        };
    }
    /**
     * Read-only token estimate of a compacted checkpoint plus harness overhead.
     * Never increments turns, checkpoints, evicts working_set items, or syncs.
     */
    estimateCompactedTokens(opts) {
        const baseOverhead = Math.max(0, opts?.baseOverheadTokens ?? 2500);
        const state = this.store.getContextState(this.sessionId);
        if (!state)
            return baseOverhead;
        const l1Bytes = utf8Bytes(buildLayer1Text(state));
        const entries = this.store.listContextEntries(this.sessionId);
        const entryLines = [];
        for (const e of entries) {
            if (e.status === "superseded")
                continue;
            entryLines.push(`- [#${e.entryId} ${e.kind}] ${e.content}`);
        }
        const evicted = this.store.listWorkingSet(this.sessionId, "evicted");
        for (const item of evicted) {
            entryLines.push(`- ${item.target} (${item.path}:L${item.lineStart}-${item.lineEnd} hash:${item.contentHash.slice(0, 8)})`);
        }
        const observations = this.store.listObservations(this.sessionId, 20);
        for (const o of observations) {
            entryLines.push(`- ${o.obsId} ${o.kind} ${o.summaryJson.status} [${o.rawBytes}B]`);
        }
        const rawL2Bytes = Math.max(utf8Bytes(buildLayer2Text(state)), utf8Bytes(entryLines.join("\n")) + 48);
        const l2Bytes = Math.min(state.l2Budget, rawL2Bytes);
        let obsUsed = 0;
        const obsCap = Math.min(Math.floor(state.l3Budget * 0.35), 8192);
        const recentObs = observations.slice(-4);
        for (let i = recentObs.length - 1; i >= 0; i--) {
            const b = utf8Bytes(recentObs[i].summaryText) + 1;
            if (obsUsed > 0 && obsUsed + b > obsCap)
                break;
            obsUsed += b;
        }
        let sourceBytes = 0;
        const activeItems = this.store.listWorkingSet(this.sessionId, "active");
        for (const item of activeItems) {
            const diskPath = join(this.projectRoot, item.path);
            if (!existsSync(diskPath)) {
                sourceBytes += utf8Bytes(`### ${item.target}\n[file deleted since focus]`) + 2;
                continue;
            }
            const allLines = readFileSync(diskPath, "utf-8").split(/\r?\n/);
            const endLine = Math.min(allLines.length, item.lineEnd);
            const startLine = Math.max(1, Math.min(endLine, item.lineStart));
            const sliceBytes = allLines
                .slice(startLine - 1, endLine)
                .reduce((acc, line, idx) => acc + utf8Bytes(`${startLine + idx}: ${line}`) + 1, 0);
            sourceBytes += utf8Bytes(`### ${item.target} (${item.path}:L${startLine}-${endLine})`) + 1 + sliceBytes + 2;
            if (sourceBytes + obsUsed >= state.l3Budget)
                break;
        }
        const l3Bytes = Math.min(state.l3Budget, sourceBytes + obsUsed + 128);
        return Math.ceil((l1Bytes + l2Bytes + l3Bytes) / 3.8) + baseOverhead;
    }
    build(opts) {
        let state = this.requireState();
        if (opts?.advanceTurn) {
            this.store.incrementContextTurn(this.sessionId);
            state = this.requireState();
        }
        const txId = this.filesystemOnly ? 0 : this.sync.ensureSynced();
        let checkpointedThisBuild = false;
        const interval = opts?.checkpointInterval ?? DEFAULT_CHECKPOINT_INTERVAL;
        if (opts?.forceCheckpoint || (state.turnCount - state.checkpointTurn >= interval && state.turnCount > state.checkpointTurn)) {
            const cp = this.checkpoint({ force: true, interval });
            checkpointedThisBuild = cp.checkpointed;
            state = this.requireState();
        }
        const layer1 = buildLayer1Text(state);
        const layer2 = buildLayer2Text(state);
        const prefix = layer2 ? `${layer1}\n\n${layer2}` : layer1;
        const prefixHash = sha256(prefix);
        // ─── Layer 3: Active working window ─────────────────────────────
        const l3Lines = [`[L3: active working window turn=${state.turnCount} tx:${txId}]`];
        const autoEvicted = [];
        const staleEvicted = [];
        const activeIncluded = [];
        // 1. Uncheckpointed context entry deltas
        const allEntries = this.store.listContextEntries(this.sessionId);
        const deltaEntries = allEntries.filter((e) => e.createdTurn > state.checkpointTurn || e.updatedTurn > state.checkpointTurn);
        if (deltaEntries.length > 0) {
            l3Lines.push("", "## Updates Since Checkpoint");
            for (const e of deltaEntries) {
                const tag = e.status === "active" ? e.kind : `${e.kind}:${e.status}`;
                l3Lines.push(`- [${tag} #${e.entryId}] ${e.content}`);
            }
        }
        // 2. Evicted pointers (uncheckpointed OR stale/deleted relative to current MVCC/disk)
        const evictedItems = this.store.listWorkingSet(this.sessionId, "evicted");
        const evictedPointers = [];
        for (const item of evictedItems) {
            const fresh = this.checkItemFreshness(item, txId);
            const isNewEviction = (item.evictedTurn ?? 0) > state.checkpointTurn;
            if (isNewEviction || fresh.stale) {
                evictedPointers.push({
                    target: item.target,
                    path: item.path,
                    lineStart: item.lineStart,
                    lineEnd: item.lineEnd,
                    contentHash: item.contentHash,
                    stale: fresh.stale,
                    deleted: fresh.deleted,
                    currentHash: fresh.currentHash,
                });
                if (fresh.stale)
                    staleEvicted.push(item.target);
            }
        }
        if (evictedPointers.length > 0) {
            l3Lines.push("", "## Evicted / Stale Source Pointers");
            for (const p of evictedPointers) {
                const flag = p.deleted
                    ? " [DELETED since eviction]"
                    : p.stale
                        ? ` [STALE: hash ${p.contentHash.slice(0, 8)} -> ${p.currentHash?.slice(0, 8) ?? "?"}]`
                        : " [evicted]";
                l3Lines.push(`- ${p.target} (${p.path}:L${p.lineStart}-${p.lineEnd} hash:${p.contentHash.slice(0, 8)})${flag}`);
            }
        }
        // 3. Live MVCC `tx diff` since checkpointTx
        if (state.checkpointTx > 0 && txId > state.checkpointTx) {
            const diff = queryTxDiff(this.store, this.sync, this.projectRoot, {
                sinceTx: state.checkpointTx,
                toTx: txId,
                includeBody: false,
            });
            if (diff.files.length > 0 || diff.symbols.length > 0) {
                const diffBudget = Math.max(512, Math.min(2048, Math.floor(state.l3Budget * 0.25)));
                l3Lines.push("", "## Live MVCC Changes Since Checkpoint", formatTxDiff(diff, diffBudget));
            }
        }
        // 4. Recent compressed observations (newest prioritized, bounded)
        const obsList = this.store.listObservations(this.sessionId, 4);
        const recentObsIds = [];
        if (obsList.length > 0) {
            l3Lines.push("", "## Recent Observations");
            const obsBudget = Math.min(Math.floor(state.l3Budget * 0.35), 8192);
            let obsUsed = 0;
            const obsBlocks = [];
            for (let i = obsList.length - 1; i >= 0; i--) {
                const o = obsList[i];
                const b = utf8Bytes(o.summaryText) + 1;
                if (obsBlocks.length > 0 && obsUsed + b > obsBudget)
                    break;
                obsBlocks.unshift(o.summaryText);
                recentObsIds.unshift(o.obsId);
                obsUsed += b;
            }
            for (const block of obsBlocks) {
                l3Lines.push(block);
            }
        }
        // 5. Active working set exact numbered source lines (LRU order: pinned DESC, lastUsedTurn DESC)
        const activeItems = this.store.listWorkingSet(this.sessionId, "active");
        const trailerReserve = 128;
        let l3Used = utf8Bytes(l3Lines.join("\n"));
        const sourceSections = [];
        const overflowPointers = [];
        let seenNonPinned = false;
        let nonPinnedOverflowed = false;
        for (let i = 0; i < activeItems.length; i++) {
            const item = activeItems[i];
            const isMostRecentNonPinned = !item.pinned && !seenNonPinned;
            if (!item.pinned)
                seenNonPinned = true;
            const diskPath = join(this.projectRoot, item.path);
            if (!item.pinned && nonPinnedOverflowed) {
                this.store.markWorkingSetEvicted(this.sessionId, item.target, state.turnCount, txId);
                autoEvicted.push(item.target);
                overflowPointers.push(`- ${item.target} (${item.path}:L${item.lineStart}-${item.lineEnd} hash:${item.contentHash.slice(0, 8)}) [auto-evicted: L3 budget]`);
                continue;
            }
            if (!existsSync(diskPath)) {
                const headerBase = `### ${item.target} (${item.path}:L${item.lineStart}-${item.lineEnd}${item.pinned ? " PINNED" : ""})`;
                sourceSections.push(`${headerBase}\n[file deleted since focus]`);
                activeIncluded.push(item.target);
                continue;
            }
            const fresh = this.checkItemFreshness(item, txId);
            if (fresh.deleted) {
                const notice = `### ${item.target} [symbol removed or renamed since focus; resolve again]`;
                sourceSections.push(notice);
                l3Used += utf8Bytes(notice) + 2;
                continue;
            }
            const allLines = readFileSync(diskPath, "utf-8").split(/\r?\n/);
            const liveStart = fresh.currentLineStart ?? item.lineStart;
            const liveEnd = fresh.currentLineEnd ?? item.lineEnd;
            const endLine = Math.min(allLines.length, liveEnd);
            const startLine = Math.max(1, Math.min(endLine, liveStart));
            const headerBase = `### ${item.target} (${item.path}:L${startLine}-${endLine}${item.pinned ? " PINNED" : ""})`;
            const numbered = allLines
                .slice(startLine - 1, endLine)
                .map((line, idx) => `${startLine + idx}: ${line}`);
            const statusTag = fresh.stale ? " [modified since focus]" : "";
            const sectionLines = [`${headerBase}${statusTag}`, ...numbered];
            const sectionText = sectionLines.join("\n");
            const sectionBytes = utf8Bytes(sectionText) + 2;
            const remaining = state.l3Budget - l3Used - trailerReserve;
            if (sectionBytes <= remaining) {
                sourceSections.push(sectionText);
                l3Used += sectionBytes;
                activeIncluded.push(item.target);
            }
            else if ((i === 0 || isMostRecentNonPinned) && remaining >= 200) {
                // Never auto-evict the single most-recent/pinned item; clip lines to fit remaining budget.
                const clipped = truncateLinesToBudget(sectionLines, remaining, `... [clipped to L3 budget; codemesh read ${item.path}:L${startLine}-${endLine}]`);
                sourceSections.push(clipped.text);
                l3Used += utf8Bytes(clipped.text) + 2;
                activeIncluded.push(item.target);
                if (!item.pinned)
                    nonPinnedOverflowed = true;
            }
            else if (item.pinned) {
                const clipped = truncateLinesToBudget(sectionLines, Math.max(160, remaining), `... [pinned item clipped to L3 budget]`);
                sourceSections.push(clipped.text);
                l3Used += utf8Bytes(clipped.text) + 2;
                activeIncluded.push(item.target);
            }
            else {
                nonPinnedOverflowed = true;
                this.store.markWorkingSetEvicted(this.sessionId, item.target, state.turnCount, txId);
                autoEvicted.push(item.target);
                overflowPointers.push(`- ${item.target} (${item.path}:L${item.lineStart}-${item.lineEnd} hash:${item.contentHash.slice(0, 8)}) [auto-evicted: L3 budget]`);
            }
        }
        if (sourceSections.length > 0) {
            l3Lines.push("", "## Active Source");
            for (const s of sourceSections)
                l3Lines.push(s);
        }
        if (overflowPointers.length > 0) {
            l3Lines.push("", "## Auto-Evicted (focus again to rehydrate)");
            for (const p of overflowPointers)
                l3Lines.push(p);
        }
        const layer3 = truncateLinesToBudget(l3Lines.flatMap((block) => block.split("\n")), state.l3Budget, "... [L3 trimmed to budget]").text;
        const fullParts = [layer1];
        if (layer2)
            fullParts.push(layer2);
        fullParts.push(layer3);
        const fullText = fullParts.join("\n\n");
        const l1Bytes = utf8Bytes(layer1);
        const l2Bytes = utf8Bytes(layer2);
        const l3Bytes = utf8Bytes(layer3);
        return {
            sessionId: this.sessionId,
            txId,
            turnCount: state.turnCount,
            checkpointTurn: state.checkpointTurn,
            checkpointTx: state.checkpointTx,
            checkpointedThisBuild,
            prefixHash,
            layer1,
            layer2,
            layer3,
            fullText,
            stats: {
                l1Bytes,
                l1Budget: state.l1Budget,
                l2Bytes,
                l2Budget: state.l2Budget,
                l3Bytes,
                l3Budget: state.l3Budget,
                totalBytes: utf8Bytes(fullText),
                totalBudget: state.l1Budget + state.l2Budget + state.l3Budget,
                activeWorkingSet: activeIncluded,
                autoEvicted,
                staleEvicted,
                recentObservations: recentObsIds,
            },
        };
    }
}
//# sourceMappingURL=manager.js.map