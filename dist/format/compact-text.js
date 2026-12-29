/**
 * Ultra-compact, deterministic plain-text formatters for LLM coding agents.
 *
 * ~3x denser than pretty-printed JSON envelopes while preserving every exact
 * `file:Lstart-Lend` coordinate, MVCC `[tx:N]` stamp, confidence tag, and hard
 * UTF-8 `maxBytes` budget.
 */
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
export function formatLocate(out, maxBytes) {
    if (out.batch && out.batch.length > 1) {
        const lines = [
            `[tx:${out.txId}] locate batch (${out.batch.length} queries) | ${out.definitions.length}/${out.totalDefinitions} defs, ${out.references.length}/${out.totalReferences} refs`,
        ];
        for (const sub of out.batch) {
            lines.push("", `## "${sub.query}" (${sub.definitions.length}/${sub.totalDefinitions} defs, ${sub.references.length}/${sub.totalReferences} refs)`);
            appendLocateBody(lines, sub);
        }
        return enforceBudget(lines, maxBytes);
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
            lines.push(`# ${e.target} [NOT FOUND]`);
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
        for (const h of out.incoming) {
            const indent = "  ".repeat(h.depth);
            const span = h.lineStart && h.lineEnd ? `:L${h.lineStart}-${h.lineEnd}` : "";
            const atLine = h.callLine ? ` @L${h.callLine}` : "";
            lines.push(`${indent}<- [${h.edgeType}:${h.confidence}] ${h.path}${span}  ${h.kind} ${h.name}${atLine}`);
        }
    }
    if (out.outgoing.length > 0) {
        lines.push("", "# Outgoing (callees / bases / imports)");
        for (const h of out.outgoing) {
            const indent = "  ".repeat(h.depth);
            const span = h.lineStart && h.lineEnd ? `:L${h.lineStart}-${h.lineEnd}` : "";
            const atLine = h.callLine ? ` @L${h.callLine}` : "";
            lines.push(`${indent}-> [${h.edgeType}:${h.confidence}] ${h.path}${span}  ${h.kind} ${h.name}${atLine}`);
        }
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