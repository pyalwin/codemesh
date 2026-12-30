/**
 * Ultra-compact, deterministic plain-text formatters for LLM coding agents.
 *
 * ~3x denser than pretty-printed JSON envelopes while preserving every exact
 * `file:Lstart-Lend` coordinate, MVCC `[tx:N]` stamp, confidence tag, and hard
 * UTF-8 `maxBytes` budget.
 */
import { getIntentProfile } from "../query/investigate.js";
const DEFAULT_MAX_BYTES = 12 * 1024;
function enforceBudget(lines, maxBytes = DEFAULT_MAX_BYTES) {
    const budget = Math.max(512, Math.min(128 * 1024, maxBytes));
    const full = lines.join("\n");
    if (Buffer.byteLength(full, "utf-8") <= budget)
        return full;
    const kept = [];
    let used = 0;
    const trailerReserve = 96;
    for (const line of lines) {
        const lineBytes = Buffer.byteLength(line, "utf-8") + 1;
        if (used + lineBytes + trailerReserve > budget) {
            const omitted = lines.length - kept.length;
            kept.push(`... [${omitted} lines omitted at ${budget}B budget; narrow path/scope or increase maxBytes]`);
            break;
        }
        kept.push(line);
        used += lineBytes;
    }
    return kept.join("\n");
}
function formatNoteTag(n) {
    const state = n.freshness === "fresh"
        ? n.status
        : n.freshness === "stale"
            ? `STALE since tx:${n.staleSinceTx ?? "?"}`
            : "DELETED target";
    return `[note:${n.noteId} ${state}] ${n.content}`;
}
// ─── 1. Atlas ───────────────────────────────────────────────────────
export function formatAtlas(out, maxBytes) {
    const langs = Object.entries(out.stats.languages)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k, v]) => `${k}:${v}`)
        .join(" ");
    const lines = [
        `[tx:${out.txId}] atlas ${out.scopePath} | ${out.stats.files} files, ${out.stats.symbols} symbols, ${out.stats.edges} edges, ${out.stats.totalLines}L (${langs})`,
    ];
    if (out.modules.length > 0) {
        lines.push("", "# Modules & Hub Files");
        for (const m of out.modules) {
            lines.push(`${m.modulePath}/ (${m.fileCount} files, ${m.totalLines}L)`);
            for (const h of m.hubs) {
                const syms = h.topSymbols.map((s) => `${s.name}:L${s.lineStart}-${s.lineEnd}`).join(", ");
                const meta = [`${h.lineCount}L`];
                if (h.incomingImports > 0)
                    meta.push(`in:${h.incomingImports}`);
                if (h.churnCount > 0)
                    meta.push(`churn:${h.churnCount}`);
                lines.push(`  ${h.path} (${meta.join(" ")})${syms ? `  [${syms}]` : ""}`);
            }
        }
    }
    if (out.moduleDependencies.length > 0) {
        lines.push("", "# Module Dependencies (imports)");
        for (const d of out.moduleDependencies) {
            lines.push(`  ${d.from} -> ${d.to} (${d.count})`);
        }
    }
    if (out.coChanges.length > 0) {
        lines.push("", "# Frequent Co-Changes (git)");
        for (const c of out.coChanges) {
            lines.push(`  ${c.from} <-> ${c.to} (${c.count}x, conf:${c.confidence})`);
        }
    }
    if (out.notes.length > 0) {
        lines.push("", "# Pinned Memory Notes");
        for (const n of out.notes) {
            lines.push(`  ${n.targetPath}: ${formatNoteTag(n)}`);
        }
    }
    return enforceBudget(lines, maxBytes);
}
// ─── 2. Locate ──────────────────────────────────────────────────────
function appendLocateBody(lines, out, indentPrefix = "") {
    if (out.definitions.length > 0) {
        lines.push(`${indentPrefix}# Definitions`);
        for (const d of out.definitions) {
            const docTag = d.doc ? `  # ${d.doc}` : "";
            lines.push(`${indentPrefix}  ${d.path}:L${d.lineStart}-${d.lineEnd}  ${d.kind} ${d.name}  [in:${d.incoming} out:${d.outgoing} ${d.matchReason}]`);
            if (d.signature)
                lines.push(`${indentPrefix}    sig: ${d.signature}${docTag}`);
            for (const n of d.notes)
                lines.push(`${indentPrefix}    ${formatNoteTag(n)}`);
        }
    }
    if (out.references.length > 0) {
        lines.push(`${indentPrefix}# References (body hits -> enclosing symbol)`);
        for (const r of out.references) {
            const owner = r.enclosingSymbol
                ? `in ${r.enclosingSymbol.kind} ${r.enclosingSymbol.name} [L${r.enclosingSymbol.lineStart}-${r.enclosingSymbol.lineEnd}]`
                : "module-level";
            lines.push(`${indentPrefix}  ${r.path}:L${r.line} (${owner})  | ${r.snippet}`);
        }
    }
    if (out.referencesIncomplete) {
        lines.push(`${indentPrefix}  [incomplete body search: ${out.referencesNote ?? "snapshot verification required"}]`);
    }
    if (out.definitions.length === 0 && out.references.length === 0) {
        lines.push(`${indentPrefix}  (no matches)`);
    }
}
function clipLinesToBudget(lines, budget) {
    const full = lines.join("\n");
    if (Buffer.byteLength(full, "utf-8") <= budget)
        return lines;
    const kept = [];
    let used = 0;
    const trailerReserve = 64;
    for (const line of lines) {
        const lineBytes = Buffer.byteLength(line, "utf-8") + 1;
        if (kept.length > 0 && used + lineBytes + trailerReserve > budget) {
            const omitted = lines.length - kept.length;
            kept.push(`  ... [${omitted} lines omitted at ${budget}B slice budget]`);
            break;
        }
        kept.push(line);
        used += lineBytes;
    }
    return kept;
}
export function formatLocate(out, maxBytes) {
    if (out.batch && out.batch.length > 1) {
        const totalBudget = Math.max(512, Math.min(128 * 1024, maxBytes ?? DEFAULT_MAX_BYTES));
        const header = `[tx:${out.txId}] locate batch (${out.batch.length} queries) | ${out.definitions.length}/${out.totalDefinitions} defs, ${out.references.length}/${out.totalReferences} refs`;
        const lines = [header];
        let remainingBudget = Math.max(256, totalBudget - Buffer.byteLength(header, "utf-8") - 32);
        for (let i = 0; i < out.batch.length; i++) {
            const sub = out.batch[i];
            const queriesLeft = out.batch.length - i;
            const sliceBudget = Math.max(120, Math.floor(remainingBudget / queriesLeft));
            const subLines = [
                `## "${sub.query}" (${sub.definitions.length}/${sub.totalDefinitions} defs, ${sub.references.length}/${sub.totalReferences} refs)`,
            ];
            appendLocateBody(subLines, sub);
            const clipped = clipLinesToBudget(subLines, sliceBudget);
            lines.push("", ...clipped);
            const usedBytes = Buffer.byteLength(clipped.join("\n"), "utf-8") + 2;
            remainingBudget = Math.max(0, remainingBudget - usedBytes);
        }
        return enforceBudget(lines, totalBudget);
    }
    const lines = [
        `[tx:${out.txId}] locate "${out.query}" | ${out.definitions.length}/${out.totalDefinitions} defs, ${out.references.length}/${out.totalReferences} refs`,
    ];
    if (out.definitions.length > 0 || out.references.length > 0 || out.referencesIncomplete) {
        lines.push("");
    }
    appendLocateBody(lines, out);
    return enforceBudget(lines, maxBytes);
}
// ─── 3. Outline ─────────────────────────────────────────────────────
export function formatOutline(out, maxBytes) {
    const lines = [`[tx:${out.txId}] outline (${out.entries.length} target${out.entries.length === 1 ? "" : "s"})`];
    for (const e of out.entries) {
        lines.push("");
        if (e.status === "not_found") {
            if (e.missingSymbol) {
                const hint = e.availableSymbols?.length ? `; top symbols: ${e.availableSymbols.join(", ")}` : "";
                lines.push(`# ${e.target} [SYMBOL NOT FOUND in ${e.path}${hint}]`);
            }
            else {
                lines.push(`# ${e.target} [NOT FOUND]`);
            }
            continue;
        }
        if (e.status === "unchanged") {
            lines.push(`# ${e.path} (${e.lineCount}L, ${e.fileHash}) [UNCHANGED — skip re-read]`);
            continue;
        }
        const delta = e.deltaStatus ? ` ${e.deltaStatus.toUpperCase()}` : "";
        lines.push(`# ${e.path} (${e.lineCount}L, ${e.language}, hash:${e.fileHash}, imports:${e.importsCount ?? 0} imported_by:${e.importedByCount ?? 0}${delta})`);
        if (e.notes && e.notes.length > 0) {
            for (const n of e.notes)
                lines.push(`  ${formatNoteTag(n)}`);
        }
        if (e.outline) {
            for (const l of e.outline.split("\n"))
                lines.push(l);
        }
        else {
            lines.push("  (no indexed symbols)");
        }
    }
    return enforceBudget(lines, maxBytes);
}
// ─── 4. Graph ───────────────────────────────────────────────────────
function formatCallSites(hop) {
    const sites = hop.callsites;
    if (!sites || sites.length === 0) {
        return hop.callLine ? ` @L${hop.callLine}` : "";
    }
    if (sites.length === 1) {
        const s = sites[0];
        return s.condition ? ` @L${s.line} [${s.condition}]` : ` @L${s.line}`;
    }
    const rendered = sites
        .slice(0, 6)
        .map((s) => (s.condition ? `@L${s.line} [${s.condition}]` : `@L${s.line}`))
        .join(", ");
    const extra = sites.length > 6 ? `, +${sites.length - 6} more` : "";
    return ` (${sites.length} callsites: ${rendered}${extra})`;
}
function appendHopTree(lines, rootId, hops, arrow) {
    const byParent = new Map();
    for (const h of hops) {
        const list = byParent.get(h.fromId) ?? [];
        list.push(h);
        byParent.set(h.fromId, list);
    }
    const emitted = new Set();
    const walk = (parentId, depth) => {
        const children = byParent.get(parentId);
        if (!children)
            return;
        for (const h of children) {
            const indent = "  ".repeat(depth);
            const span = h.lineStart && h.lineEnd ? `:L${h.lineStart}-${h.lineEnd}` : "";
            const siteInfo = formatCallSites(h);
            lines.push(`${indent}${arrow} [${h.edgeType}:${h.confidence}] ${h.path}${span}  ${h.kind} ${h.name}${siteInfo}`);
            if (!emitted.has(h.nodeId)) {
                emitted.add(h.nodeId);
                walk(h.nodeId, depth + 1);
            }
        }
    };
    walk(rootId, 1);
}
export function formatGraph(out, maxBytes) {
    if (out.status === "not_found") {
        return `[tx:${out.txId}] graph "${out.target}" [NOT FOUND — use codemesh_locate to find exact symbol/path]`;
    }
    if (out.status === "ambiguous") {
        const lines = [`[tx:${out.txId}] graph "${out.target}" [AMBIGUOUS — specify path:Symbol or exact ID]`];
        for (const c of out.ambiguousCandidates ?? []) {
            lines.push(`  ${c.path}:L${c.lineStart}-${c.lineEnd}  ${c.kind} ${c.name}  (${c.id})`);
        }
        return enforceBudget(lines, maxBytes);
    }
    const r = out.root;
    const rootSpan = r.lineStart && r.lineEnd ? `:L${r.lineStart}-${r.lineEnd}` : "";
    const hints = [];
    if (out.clampedDepthFrom !== undefined)
        hints.push(`depth clamped ${out.clampedDepthFrom}->3`);
    if (out.overloadsSkipped)
        hints.push(`${out.overloadsSkipped} overload stub${out.overloadsSkipped === 1 ? "" : "s"} skipped`);
    if (out.omittedTestHops) {
        hints.push(`${out.omittedTestHops} test hop${out.omittedTestHops === 1 ? "" : "s"} omitted; includeTests=true to show`);
    }
    const hintStr = hints.length > 0 ? ` [${hints.join("; ")}]` : "";
    const lines = [`[tx:${out.txId}] graph ${r.kind} ${r.name} (${r.path}${rootSpan})${hintStr}`];
    if (r.signature)
        lines.push(`  sig: ${r.signature}`);
    for (const n of r.notes)
        lines.push(`  ${formatNoteTag(n)}`);
    if (out.incoming.length > 0) {
        lines.push("", "# Incoming (callers / subclasses / importers)");
        appendHopTree(lines, r.id, out.incoming, "<-");
    }
    if (out.outgoing.length > 0) {
        lines.push("", "# Outgoing (callees / bases / imports)");
        appendHopTree(lines, r.id, out.outgoing, "->");
    }
    if (out.coChanges.length > 0) {
        lines.push("", "# Git Co-Changes");
        for (const c of out.coChanges) {
            lines.push(`  <-> ${c.path} (${c.count}x, conf:${c.confidence})`);
        }
    }
    if (out.incoming.length === 0 && out.outgoing.length === 0 && out.coChanges.length === 0) {
        if (out.omittedTestHops) {
            lines.push(`  (0 production edges; ${out.omittedTestHops} test hop${out.omittedTestHops === 1 ? "" : "s"} omitted — pass includeTests=true to show)`);
        }
        else {
            lines.push("  (no graph edges recorded for this target)");
        }
    }
    return enforceBudget(lines, maxBytes);
}
// ─── 4b. Investigate (Source-Backed, Session-Deduplicated Dossier) ──
function formatLineRanges(ranges) {
    if (!ranges || ranges.length === 0)
        return "";
    return ranges.map(([s, e]) => (s === e ? `L${s}` : `L${s}-${e}`)).join(", ");
}
function formatSingleInvestigate(out, maxBudget) {
    if (out.status === "not_found") {
        return `[tx:${out.txId}] investigate "${out.target}" [NOT FOUND — use codemesh_locate to find exact symbol/path]`;
    }
    if (out.status === "ambiguous") {
        const lines = [`[tx:${out.txId}] investigate "${out.target}" [AMBIGUOUS — specify path:Symbol or exact ID]`];
        for (const c of out.ambiguousCandidates ?? []) {
            lines.push(`  ${c.path}:L${c.lineStart}-${c.lineEnd}  ${c.kind} ${c.name}  (${c.id})`);
        }
        return enforceBudget(lines, maxBudget);
    }
    const profile = getIntentProfile(out.intent);
    const r = out.root;
    const hints = [`intent:${out.intent}`];
    if (out.overloadsSkipped)
        hints.push(`${out.overloadsSkipped} overload stub${out.overloadsSkipped === 1 ? "" : "s"} skipped`);
    const lines = [
        `[tx:${out.txId}] investigate ${r.kind} ${r.name} (${r.path}:L${r.lineStart}-${r.lineEnd}) [${hints.join("; ")}]`,
    ];
    if (r.signature)
        lines.push(`  sig: ${r.signature}`);
    if (r.doc)
        lines.push(`  doc: ${r.doc}`);
    for (const n of r.notes)
        lines.push(`  ${formatNoteTag(n)}`);
    // Emit `# Source` FIRST — `queryInvestigate` already sized `out.source.lines` strictly within
    // the post-metadata byte budget before recording in `read_ledger`, so every delivered line
    // survives intact without post-hoc clipping!
    if (out.source) {
        const src = out.source;
        if (src.status === "omitted") {
            // `--no-source`: intentionally omit source section to avoid duplicating shell reads
        }
        else if (src.status === "unchanged_in_session") {
            lines.push("", `# Source (${src.path}:L${src.lineStart}-${src.lineEnd}, hash:${src.fileHash})`, `  [UNCHANGED in session since tx:${src.previousTxId ?? "?"} — ${src.totalLines}L body intact; re-read skipped]`);
        }
        else if (src.status === "class_skeleton") {
            lines.push("", `# Source Skeleton (${src.path}:L${src.lineStart}-${src.lineEnd}, ${src.totalLines}L, hash:${src.fileHash})`, `  [${src.note ?? "large class skeleton; pass --expand-class or target Class.method for full body"}]`);
            const skelCap = Math.max(256, Math.floor(maxBudget * 0.55));
            const clippedSkel = clipLinesToBudget(src.skeletonLines ?? [], skelCap);
            lines.push(...clippedSkel);
        }
        else if (src.status === "unavailable") {
            lines.push("", `# Source (${src.path}:L${src.lineStart}-${src.lineEnd}) [UNAVAILABLE: ${src.note ?? "unreadable"}]`);
        }
        else {
            const modTag = src.status === "modified_since_session" ? ` MODIFIED since tx:${src.previousTxId ?? "?"}` : "";
            lines.push("", `# Source (${src.path}:L${src.lineStart}-${src.lineEnd}, hash:${src.fileHash}${modTag})`);
            if (src.status === "partial_in_session" && src.alreadyDeliveredRanges?.length) {
                const prevStr = formatLineRanges(src.alreadyDeliveredRanges);
                const nowStr = formatLineRanges(src.deliveredRanges);
                lines.push(`  [${prevStr} already delivered in session; showing unread ${nowStr}]`);
            }
            for (const l of src.lines ?? []) {
                lines.push(`L${l.line}: ${l.text}`);
            }
            if (src.truncatedLines && src.truncatedLines > 0) {
                const remStr = formatLineRanges(src.remainingRanges);
                const remTag = remStr ? ` (${remStr})` : "";
                lines.push(`  ... [${src.truncatedLines} unread line${src.truncatedLines === 1 ? "" : "s"} remaining${remTag}; re-run with same --session or higher --budget]`);
            }
        }
    }
    // Incremental metadata deduplication: skip repeating unchanged deps/callers/tests/unresolved in same session!
    if (out.metadataStatus === "unchanged_in_session") {
        lines.push("", `# Metadata [UNCHANGED in session since tx:${out.metadataPreviousTxId ?? "?"}]`);
        return enforceBudget(lines, maxBudget);
    }
    // Build intent-prioritized metadata sections and fit them cleanly inside the remaining budget
    const metaSections = [];
    if (out.debugPaths && out.debugPaths.length > 0 && profile.debugPathsShare > 0) {
        const dpLines = out.debugPaths.map((d) => `  L${d.line} [${d.kind}] ${d.text}`);
        metaSections.push({ title: "# Exception & Cleanup Paths", body: dpLines, maxShare: profile.debugPathsShare });
    }
    if (out.outgoing.length > 0) {
        const depLines = [];
        appendHopTree(depLines, r.id, out.outgoing, "->");
        metaSections.push({ title: "# Dependencies (outgoing callsites & conditions)", body: depLines, maxShare: profile.outgoingShare });
    }
    if (out.incoming.length > 0) {
        const callerLines = [];
        appendHopTree(callerLines, r.id, out.incoming, "<-");
        metaSections.push({ title: "# Callers (impact)", body: callerLines, maxShare: profile.incomingShare });
    }
    if (out.relevantTests.length > 0) {
        const testLines = [];
        for (const t of out.relevantTests) {
            if (t.reason === "calls" || t.reason === "indirect_call") {
                const span = t.lineStart && t.lineEnd ? `:L${t.lineStart}-${t.lineEnd}` : "";
                const at = t.callLine ? ` @L${t.callLine}` : "";
                const tag = t.reason === "calls" ? `test:${t.confidence}` : `via-caller:${t.confidence}`;
                testLines.push(`  [${tag}] ${t.path}${span}${t.name ? `  ${t.name}` : ""}${at}`);
            }
            else if (t.reason === "fts_match") {
                const span = t.lineStart && t.lineEnd ? `:L${t.lineStart}-${t.lineEnd}` : "";
                testLines.push(`  [test:match] ${t.path}${span}${t.name ? `  ${t.name}` : ""}`);
            }
            else {
                testLines.push(`  [co_change:${t.confidence}] ${t.path}`);
            }
        }
        metaSections.push({ title: "# Relevant Tests", body: testLines, maxShare: profile.testsShare });
    }
    if (out.unresolvedCalls.length > 0) {
        const unresLines = [];
        for (const u of out.unresolvedCalls) {
            const cond = u.condition ? ` [${u.condition}]` : "";
            unresLines.push(`  L${u.line}  ${u.expression}  (${u.reason})${cond}`);
        }
        metaSections.push({ title: "# Unresolved Calls (verify if relevant)", body: unresLines, maxShare: profile.unresolvedShare });
    }
    // Order metadata sections by intent priority
    if (out.intent === "debug") {
        const order = (t) => t.includes("Exception") ? 0 : t.includes("Tests") ? 1 : t.includes("Dependencies") ? 2 : t.includes("Unresolved") ? 3 : 4;
        metaSections.sort((a, b) => order(a.title) - order(b.title));
    }
    else if (out.intent === "understand") {
        const order = (t) => t.includes("Dependencies") ? 0 : t.includes("Callers") ? 1 : t.includes("Unresolved") ? 2 : 3;
        metaSections.sort((a, b) => order(a.title) - order(b.title));
    }
    const usedSoFar = Buffer.byteLength(lines.join("\n"), "utf-8");
    let remainingForMeta = Math.max(0, maxBudget - usedSoFar - 24);
    const baseAvail = Math.max(256, maxBudget - 128);
    for (let i = 0; i < metaSections.length && remainingForMeta >= 96; i++) {
        const sec = metaSections[i];
        const leftCount = metaSections.length - i;
        const shareCap = Math.max(160, Math.floor(baseAvail * sec.maxShare));
        const fairCap = Math.max(120, Math.floor(remainingForMeta / leftCount));
        const secCap = Math.min(remainingForMeta, Math.max(fairCap, shareCap));
        const clipped = clipLinesToBudget([sec.title, ...sec.body], secCap);
        const bytes = Buffer.byteLength(clipped.join("\n"), "utf-8") + 2;
        if (bytes > remainingForMeta + 16)
            continue;
        lines.push("", ...clipped);
        remainingForMeta = Math.max(0, remainingForMeta - bytes);
    }
    return enforceBudget(lines, maxBudget);
}
export function formatInvestigate(out, budget) {
    const maxBudget = Math.max(512, Math.min(65536, budget ?? out.budget ?? 4096));
    if (out.batch && out.batch.length > 1) {
        const lines = [
            `[tx:${out.txId}] investigate batch (${out.batch.length} targets, intent:${out.intent}, budget:${maxBudget}B)`,
        ];
        for (const sub of out.batch) {
            lines.push("", formatSingleInvestigate(sub, sub.budget));
        }
        return enforceBudget(lines, maxBudget);
    }
    return formatSingleInvestigate(out, maxBudget);
}
// ─── 4c. Cross-Tool Session Read & Record-Read ──────────────────────
export function formatRead(out, maxBytes = 16384) {
    const sessTag = out.sessionId ? ` session:${out.sessionId}` : "";
    const lines = [
        `[tx:${out.txId}] read (${out.entries.length} target${out.entries.length === 1 ? "" : "s"}${sessTag})`,
    ];
    for (const e of out.entries) {
        lines.push("");
        if (e.status === "not_found") {
            lines.push(`# ${e.target} [NOT FOUND${e.note ? `: ${e.note}` : ""}]`);
            continue;
        }
        if (e.status === "unavailable") {
            lines.push(`# ${e.target} [UNAVAILABLE: ${e.note ?? "unreadable"}]`);
            continue;
        }
        const symTag = e.symbolName ? ` ${e.symbolName}` : "";
        if (e.status === "unchanged_in_session") {
            lines.push(`# ${e.path}:L${e.lineStart}-${e.lineEnd}${symTag} (hash:${e.fileHash})`, `  [UNCHANGED in session since tx:${e.previousTxId ?? "?"} — ${e.totalLines}L intact; re-read skipped]`);
            continue;
        }
        const modTag = e.status === "modified_since_session" ? ` MODIFIED since tx:${e.previousTxId ?? "?"}` : "";
        lines.push(`# ${e.path}:L${e.lineStart}-${e.lineEnd}${symTag} (hash:${e.fileHash}${modTag})`);
        if (e.status === "partial_in_session" && e.alreadyDeliveredRanges?.length) {
            lines.push(`  [${formatLineRanges(e.alreadyDeliveredRanges)} already delivered in session; showing unread ${formatLineRanges(e.deliveredRanges)}]`);
        }
        for (const l of e.lines ?? []) {
            lines.push(`L${l.line}: ${l.text}`);
        }
        if (e.truncatedLines && e.truncatedLines > 0) {
            lines.push(`  ... [${e.truncatedLines} unread line${e.truncatedLines === 1 ? "" : "s"} remaining (${formatLineRanges(e.remainingRanges)}); re-run with same --session or higher --max-bytes]`);
        }
    }
    return enforceBudget(lines, maxBytes);
}
export function formatRecordRead(out) {
    const ok = out.recorded.filter((r) => r.status === "recorded");
    const lines = [`[tx:${out.txId}] session:${out.sessionId} recorded ${ok.length}/${out.recorded.length} read range(s)`];
    for (const r of out.recorded) {
        if (r.status === "recorded") {
            lines.push(`  + ${r.path}:L${r.lineStart}-${r.lineEnd}`);
        }
        else {
            lines.push(`  ! ${r.target} [NOT FOUND]`);
        }
    }
    return lines.join("\n");
}
// ─── 5. MVCC Tx Status & Diff ───────────────────────────────────────
export function formatTxStatus(out, maxBytes) {
    const lines = [
        `[tx:${out.headTx}] mvcc status | ${out.liveFiles} files, ${out.liveSymbols} symbols, ${out.liveEdges} edges | CAS:${out.casFilesCached} cached | notes:${out.pinnedNotes} | active sessions:${out.activeSessions.length}`,
    ];
    if (out.activeSessions.length > 0) {
        lines.push("", "# Active Sessions (GC xmin-horizon)");
        for (const s of out.activeSessions) {
            lines.push(`  ${s.sessionId}  last_seen_tx:${s.lastSeenTx}  epoch:${s.contextEpoch}`);
        }
    }
    if (out.recentTransactions.length > 0) {
        lines.push("", "# Recent Transactions");
        for (const t of out.recentTransactions) {
            const git = t.gitHead ? ` git:${t.gitHead}` : "";
            lines.push(`  tx:${t.txId} (${t.kind}${git}) ${t.summary}  ${t.createdAt}`);
        }
    }
    return enforceBudget(lines, maxBytes);
}
export function formatTxDiff(diff, maxBytes) {
    const s = diff.summary;
    const lines = [
        `[tx:${diff.sinceTx} -> tx:${diff.toTx}] diff | ${s.filesChanged} files changed | symbols: +${s.added} ~${s.modified} (modified) ↕${s.moved} (moved/skip re-read) -${s.deleted}`,
    ];
    if (diff.files.length === 0) {
        lines.push("  (no structural changes — all previously read coordinates remain valid)");
        return lines.join("\n");
    }
    lines.push("", "# Files");
    for (const f of diff.files) {
        lines.push(`  ${f.status.toUpperCase().padEnd(8)} ${f.path}`);
    }
    if (diff.symbols.length > 0) {
        lines.push("", "# Symbols");
        const nonMoved = diff.symbols.filter((sym) => sym.status !== "moved");
        const movedByFile = new Map();
        for (const sym of diff.symbols) {
            if (sym.status === "moved") {
                const list = movedByFile.get(sym.path) ?? [];
                list.push(sym);
                movedByFile.set(sym.path, list);
            }
        }
        for (const sym of nonMoved) {
            const tag = sym.status.toUpperCase().padEnd(8);
            if (sym.status === "modified") {
                lines.push(`  ${tag} ${sym.path}:${sym.name}  L${sym.oldSpan[0]}-${sym.oldSpan[1]} -> L${sym.newSpan[0]}-${sym.newSpan[1]}  (body changed)`);
            }
            else if (sym.status === "added") {
                lines.push(`  ${tag} ${sym.path}:L${sym.newSpan[0]}-${sym.newSpan[1]}  ${sym.kind} ${sym.name}`);
            }
            else {
                lines.push(`  ${tag} ${sym.path}:L${sym.oldSpan[0]}-${sym.oldSpan[1]}  ${sym.kind} ${sym.name}`);
            }
            if (sym.bodyPreview) {
                for (const pl of sym.bodyPreview.split("\n")) {
                    lines.push(`    | ${pl}`);
                }
            }
        }
        for (const [filePath, movedSyms] of movedByFile) {
            if (movedSyms.length <= 5) {
                for (const sym of movedSyms) {
                    lines.push(`  ${"MOVED".padEnd(8)} ${sym.path}:${sym.name}  L${sym.oldSpan[0]}-${sym.oldSpan[1]} -> L${sym.newSpan[0]}-${sym.newSpan[1]}  (body unchanged — skip re-read)`);
                }
            }
            else {
                const deltas = new Set(movedSyms.map((s) => s.newSpan[0] - s.oldSpan[0]));
                const shiftLabel = deltas.size === 1
                    ? `by ${[...deltas][0] >= 0 ? "+" : ""}${[...deltas][0]}L`
                    : `across L${Math.min(...movedSyms.map((s) => s.newSpan[0]))}-${Math.max(...movedSyms.map((s) => s.newSpan[1]))}`;
                lines.push(`  ${"MOVED".padEnd(8)} ${filePath}: ${movedSyms.length} symbols shifted ${shiftLabel} (bodies unchanged — skip re-read)`);
            }
        }
    }
    if (diff.notes.length > 0) {
        lines.push("", "# Pinned Note Freshness Changes");
        for (const n of diff.notes) {
            lines.push(`  ${n.status.toUpperCase().padEnd(8)} ${n.targetPath} [${n.noteId}] ${n.content}`);
        }
    }
    return enforceBudget(lines, maxBytes);
}
// ─── 6. Memory Notes ────────────────────────────────────────────────
export function formatPinResult(out) {
    if (out.status === "not_found") {
        return `[tx:${out.txId}] pin failed: target not found`;
    }
    if (out.status === "ambiguous") {
        return `[tx:${out.txId}] pin ambiguous; specify exact ID:\n${(out.candidates ?? []).map((c) => `  ${c}`).join("\n")}`;
    }
    const n = out.note;
    const hash = (n.targetBodyHash ?? n.targetFileHash ?? "").slice(0, 8);
    return `[tx:${out.txId}] pinned ${n.noteId} -> ${out.targetName} (hash:${hash}, ${n.status})`;
}
export function formatNotesList(out, maxBytes) {
    const lines = [`[tx:${out.txId}] memory notes (${out.notes.length})`];
    for (const n of out.notes) {
        lines.push(`  ${n.targetId} (${n.targetPath})  ${formatNoteTag(n)}`);
    }
    if (out.notes.length === 0)
        lines.push("  (no pinned notes)");
    return enforceBudget(lines, maxBytes);
}
//# sourceMappingURL=compact-text.js.map