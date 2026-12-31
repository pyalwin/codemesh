/**
 * Automatic zero-LLM context selector (v2.6.0).
 *
 * Extracts file paths, backticked/CamelCase/snake_case identifiers, and sibling
 * prefix stems directly from a user task prompt, ranks symbols across the live
 * MVCC index + resolved 1-hop `calls` graph, deduplicates spans already present
 * in the session's `read_ledger`, attaches compact MVCC `tx diff` deltas on
 * follow-up turns, and packs exact numbered source lines strictly within a
 * UTF-8 budget. Zero LLM calls.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatTxDiff } from "../format/compact-text.js";
import { isTestPath } from "../indexer/call-binder.js";
import { queryTxDiff } from "../query/tx.js";
const DEFAULT_SELECT_BUDGET = 4096;
const MAX_LINES_PER_SYMBOL = 60;
const STOP_WORDS = new Set([
    "string", "strings", "number", "boolean", "object", "array", "void", "null", "true", "false",
    "return", "returns", "returning", "default", "error", "errors", "method", "methods",
    "function", "functions", "class", "classes", "struct", "interface", "type", "types",
    "test", "tests", "testing", "unit", "pass", "passes", "passing", "fail", "fails", "failing",
    "phase", "review", "ensure", "verify", "existing", "behavior", "follow", "followup",
    "implement", "implementation", "create", "update", "modify", "change", "changes",
    "without", "breaking", "matching", "preserve", "preserves", "already", "inside",
    "should", "would", "could", "using", "based", "when", "then", "else", "with", "from",
    "into", "that", "this", "these", "those", "both", "each", "also", "only", "same",
    "make", "keep", "call", "done", "file", "files", "line", "lines", "code", "work",
    "value", "values", "missing", "empty", "custom", "header", "headers", "response",
    "message", "check", "checks", "coverage", "explicit", "comment", "comments", "notes",
    "colleague", "inserted", "shifting", "shifted", "disk", "package", "module", "repo",
    "add", "adds", "new", "run", "runs", "all", "any", "not", "but", "for", "the", "and",
    "iterable", "promise", "record", "unknown", "application", "charset", "ndjson",
    "stringify", "utf", "src", "run_tests", "content",
]);
const BUILTIN_SKIP = new Set([
    "JSON", "UTF", "Response", "Error", "Promise", "Iterable", "Record",
    "Array", "Object", "String", "Number", "Boolean", "Map", "Set",
]);
const LANG_KEYWORDS = new Set([
    "this", "self", "new", "var", "let", "const", "return", "true", "false",
    "null", "void", "def", "class", "function",
]);
function utf8Bytes(s) {
    return Buffer.byteLength(s, "utf-8");
}
function splitCamel(token) {
    return token
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[\s_]+/)
        .filter(Boolean);
}
function isUsefulToken(tok) {
    if (tok.length < 3)
        return false;
    if (BUILTIN_SKIP.has(tok))
        return false;
    return !STOP_WORDS.has(tok.toLowerCase());
}
/**
 * Extract explicit file paths, identifiers, CamelCase/snake_case sibling stems,
 * and FTS terms deterministically from natural-language task instructions.
 */
export function extractTaskSignals(task) {
    const files = new Set();
    const identifiers = new Set();
    const siblingStems = new Set();
    const ftsTerms = new Set();
    // 1. Explicit file paths (e.g. src/context.ts, context.go, src/_pytest/runner.py)
    for (const m of task.matchAll(/\b([A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|c|cc|cpp|h|hpp))\b/g)) {
        const clean = m[1].replace(/^(\.\/)+/, "");
        if (!clean.includes(".."))
            files.add(clean);
    }
    const pushIdent = (raw, allowMemberLeaf = false) => {
        const cleaned = raw.trim().replace(/^[(*&]+|[(),:;.*&]+$/g, "");
        if (!cleaned || cleaned.includes("/") || /\.\w{1,4}$/.test(cleaned))
            return;
        // Split dotted/method expressions like `c.Errors.ByTypeFirst` or `Context.GetString`
        const segments = cleaned.split(/[.#]+/).filter(Boolean);
        for (let sIdx = 0; sIdx < segments.length; sIdx++) {
            const seg = segments[sIdx];
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(seg))
                continue;
            if (BUILTIN_SKIP.has(seg))
                continue;
            const isMemberLeaf = allowMemberLeaf && segments.length >= 2 && sIdx > 0;
            const useful = isMemberLeaf
                ? seg.length >= 3 && !LANG_KEYWORDS.has(seg.toLowerCase())
                : isUsefulToken(seg);
            if (!useful)
                continue;
            identifiers.add(seg);
            if (isUsefulToken(seg))
                ftsTerms.add(seg);
            // Synthesize sibling prefix stems for multi-word CamelCase or snake_case identifiers
            const parts = splitCamel(seg);
            if (parts.length >= 2) {
                const hasUnderscore = seg.includes("_");
                let acc = parts[0];
                for (let i = 1; i < parts.length; i++) {
                    if (acc.length >= 4 && isUsefulToken(acc)) {
                        siblingStems.add(acc);
                    }
                    acc = hasUnderscore ? `${acc}_${parts[i]}` : `${acc}${parts[i]}`;
                }
                // Also add non-stopword constituent words for FTS fallback (e.g. "Bytesize", "Finalized")
                for (const p of parts) {
                    if (p.length >= 4 && isUsefulToken(p))
                        ftsTerms.add(p);
                }
            }
        }
    };
    // 2. Backticked code spans
    for (const m of task.matchAll(/`([^`]{1,120})`/g)) {
        const inside = m[1];
        for (const tok of inside.matchAll(/[A-Za-z_][A-Za-z0-9_.#]*/g)) {
            pushIdent(tok[0], true);
        }
    }
    // 3. CamelCase & snake_case identifiers in prose
    for (const m of task.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{3,})\b/g)) {
        const tok = m[1];
        if (/[a-z][A-Z]/.test(tok) || (tok.includes("_") && tok.length >= 5) || /^[A-Z][a-z]+[A-Z]/.test(tok)) {
            pushIdent(tok, false);
        }
    }
    return {
        files: [...files].slice(0, 8),
        identifiers: [...identifiers].slice(0, 20),
        siblingStems: [...siblingStems].slice(0, 20),
        ftsTerms: [...ftsTerms].slice(0, 16),
    };
}
function escapeLike(s) {
    return s.replace(/[\\%_]/g, "\\$&");
}
function findCoveringRead(ledger, path, lineStart, lineEnd, fileHash) {
    const hits = ledger.filter((e) => e.path === path &&
        e.bodyHash === fileHash &&
        e.lineStart <= lineStart &&
        e.lineEnd >= lineEnd);
    hits.sort((a, b) => b.txId - a.txId);
    return hits[0] ?? null;
}
function readNumberedSlice(projectRoot, relPath, start, end, maxLines) {
    const disk = join(projectRoot, relPath);
    if (!existsSync(disk))
        return null;
    const all = readFileSync(disk, "utf-8").split(/\r?\n/);
    const s = Math.max(1, Math.min(all.length, start));
    const targetEnd = Math.max(s, Math.min(all.length, end));
    const cappedEnd = Math.min(targetEnd, s + maxLines - 1);
    const lines = [];
    for (let ln = s; ln <= cappedEnd; ln++) {
        lines.push(`${ln}: ${all[ln - 1]}`);
    }
    return {
        lines,
        deliveredStart: s,
        deliveredEnd: cappedEnd,
        clipped: cappedEnd < targetEnd,
    };
}
function isParentContainer(a, b) {
    return (a.path === b.path &&
        a.id !== b.id &&
        a.lineStart <= b.lineStart &&
        a.lineEnd >= b.lineEnd &&
        a.lineEnd - a.lineStart > b.lineEnd - b.lineStart);
}
export function selectContext(store, sync, projectRoot, input) {
    const t0 = performance.now();
    const budget = Math.max(512, Math.min(32768, input.budget ?? DEFAULT_SELECT_BUDGET));
    const maxSymbols = Math.max(1, Math.min(10, input.maxSymbols ?? 6));
    const txId = sync.ensureSynced();
    const signals = extractTaskSignals(input.task);
    const prevSession = input.sessionId ? store.getSession(input.sessionId) : null;
    const effectiveSinceTx = input.sinceTx ??
        (prevSession && prevSession.lastSeenTx > 0 && prevSession.lastSeenTx < txId
            ? prevSession.lastSeenTx
            : undefined);
    if (input.sessionId) {
        store.touchSession(input.sessionId, txId);
    }
    // Optional MVCC diff when session saw an earlier tx (e.g. colleague line-shift between phases)
    let diff;
    let diffText;
    let diffBudgetUsed = 0;
    if (effectiveSinceTx !== undefined && effectiveSinceTx < txId && input.includeDiff !== false) {
        const d = queryTxDiff(store, sync, projectRoot, {
            sinceTx: effectiveSinceTx,
            toTx: txId,
            includeBody: false,
        });
        if (d.files.length > 0 || d.symbols.length > 0) {
            diff = d;
            const diffBudget = Math.max(512, Math.min(1024, Math.floor(budget * 0.25)));
            diffText = formatTxDiff(d, diffBudget);
            diffBudgetUsed = utf8Bytes(diffText) + 16;
        }
    }
    // Resolve explicit mentioned files and derive production counterparts from test files
    const mentionedFiles = new Set();
    const counterpartFiles = new Set();
    const allLiveFiles = store.getFiles(txId);
    const deriveCounterpartCandidates = (p) => {
        const slash = p.lastIndexOf("/");
        const dir = slash >= 0 ? p.slice(0, slash + 1) : "";
        const base = slash >= 0 ? p.slice(slash + 1) : p;
        const cands = [];
        const sufM = base.match(/^(.+)(?:\.test|\.spec|_test)(\.[^.]+)$/);
        if (sufM) {
            cands.push(`${dir}${sufM[1]}${sufM[2]}`);
            cands.push(`${sufM[1]}${sufM[2]}`);
        }
        const preM = base.match(/^test_(.+)(\.[^.]+)$/);
        if (preM) {
            cands.push(`${dir}${preM[1]}${preM[2]}`);
            cands.push(`${preM[1]}${preM[2]}`);
        }
        return cands;
    };
    for (const f of signals.files) {
        const exact = allLiveFiles.find((lf) => lf.path === f || lf.path.endsWith("/" + f));
        if (exact) {
            mentionedFiles.add(exact.path);
            if (isTestPath(exact.path)) {
                for (const cand of deriveCounterpartCandidates(exact.path)) {
                    for (const lf of allLiveFiles) {
                        if (!isTestPath(lf.path) && (lf.path === cand || lf.path.endsWith("/" + cand))) {
                            counterpartFiles.add(lf.path);
                        }
                    }
                }
            }
        }
    }
    const lowerIdents = new Set(signals.identifiers.map((s) => s.toLowerCase()));
    const candidates = new Map();
    const fileDistinctSignals = new Map();
    const recordSignal = (path, sig) => {
        let set = fileDistinctSignals.get(path);
        if (!set) {
            set = new Set();
            fileDistinctSignals.set(path, set);
        }
        set.add(sig.toLowerCase());
    };
    const addScore = (sym, pts, reason) => {
        let entry = candidates.get(sym.id);
        if (!entry) {
            const base = isTestPath(sym.path) ? -30 : 25;
            entry = { sym, score: base, reasons: new Set() };
            candidates.set(sym.id, entry);
        }
        entry.score += pts;
        entry.reasons.add(reason);
    };
    // 1. Exact symbol/leaf matches (at most once per tok per sym.id; actionable kinds weighted higher)
    for (const tok of signals.identifiers) {
        const matchedForTok = new Set();
        const combined = [
            ...store.getSymbols({ asOfTx: txId, name: tok }),
            ...store.getSymbols({ asOfTx: txId, leafName: tok }),
        ];
        for (const sym of combined) {
            if (matchedForTok.has(sym.id))
                continue;
            matchedForTok.add(sym.id);
            const isActionable = sym.kind === "function" || sym.kind === "method";
            const basePts = isActionable ? 110 : 85;
            const ownerPart = sym.name.includes(".") ? sym.name.split(".")[0].toLowerCase() : "";
            const ownerBonus = ownerPart && lowerIdents.has(ownerPart) ? 45 : 0;
            addScore(sym, basePts + ownerBonus, ownerBonus ? `exact:${tok}+owner` : `exact:${tok}`);
            recordSignal(sym.path, tok);
        }
    }
    // 2. Sibling-stem exact & prefix matches (e.g. `GetStringOrDefault` -> `GetString`, `ByTypeFirst` -> `ByType`)
    const prefixStmt = store.db.prepare(`SELECT id, path, name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, exported, pagerank, xmin, xmax
     FROM tx_symbols
     WHERE xmax IS NULL AND (leaf_name = ? OR leaf_name LIKE ? ESCAPE '\\')
     LIMIT 12`);
    const visStmt = store.db.prepare(`SELECT id, path, name, leaf_name, kind, line_start, line_end, signature, doc, body_hash, exported, pagerank, xmin, xmax
     FROM tx_symbols
     WHERE xmin <= ? AND (xmax IS NULL OR xmax > ?) AND (leaf_name = ? OR leaf_name LIKE ? ESCAPE '\\')
     LIMIT 12`);
    const headTx = store.getHeadTx();
    for (const stem of signals.siblingStems) {
        const rows = (txId === headTx
            ? prefixStmt.all(stem, `${escapeLike(stem)}%`)
            : visStmt.all(txId, txId, stem, `${escapeLike(stem)}%`));
        for (const r of rows) {
            const sym = {
                id: r.id,
                path: r.path,
                name: r.name,
                leafName: r.leaf_name,
                kind: r.kind,
                lineStart: r.line_start,
                lineEnd: r.line_end,
                signature: r.signature,
                doc: r.doc,
                bodyHash: r.body_hash,
                exported: r.exported === 1,
                pagerank: r.pagerank,
                xmin: r.xmin,
                xmax: r.xmax,
            };
            const isExactStem = sym.leafName === stem;
            const ownerPart = sym.name.includes(".") ? sym.name.split(".")[0].toLowerCase() : "";
            const ownerBonus = ownerPart && lowerIdents.has(ownerPart) ? 20 : 0;
            addScore(sym, (isExactStem ? 80 : 45) + ownerBonus, isExactStem ? `sibling:${stem}` : `prefix:${stem}`);
            recordSignal(sym.path, stem);
        }
    }
    // 3. FTS5 search on task identifiers
    const ftsQuery = signals.ftsTerms.slice(0, 8).join(" ");
    if (ftsQuery) {
        for (const hit of store.searchFts(ftsQuery, { asOfTx: txId, limit: 20 })) {
            addScore(hit.symbol, 25, "fts");
        }
    }
    // 4. File-affinity + multi-signal file-consensus bonus on already matched symbols
    for (const c of candidates.values()) {
        if (mentionedFiles.has(c.sym.path)) {
            c.score += 55;
            c.reasons.add(`file:${c.sym.path}`);
        }
        else if (counterpartFiles.has(c.sym.path)) {
            c.score += 45;
            c.reasons.add(`counterpart:${c.sym.path}`);
        }
        const distinct = fileDistinctSignals.get(c.sym.path)?.size ?? 0;
        if (distinct >= 2) {
            c.score += 15 * Math.min(3, distinct - 1);
            c.reasons.add(`consensus:${distinct}`);
        }
    }
    // 5. 1-hop resolved `calls` expansion from top 3 production anchor symbols
    const initialProd = [...candidates.values()]
        .filter((c) => !isTestPath(c.sym.path) && c.sym.kind !== "class" && c.sym.kind !== "interface")
        .sort((a, b) => b.score - a.score || b.sym.pagerank - a.sym.pagerank || a.sym.id.localeCompare(b.sym.id))
        .slice(0, 3);
    for (const anchor of initialProd) {
        const outEdges = store.getEdges({ fromId: anchor.sym.id, asOfTx: txId, types: ["calls"] });
        for (const edge of outEdges) {
            if (edge.confidence !== "resolved")
                continue;
            if (isTestPath(edge.toPath))
                continue;
            const target = store.getSymbolById(edge.toId, txId);
            if (target) {
                addScore(target, 40, `callee_of:${anchor.sym.leafName}`);
            }
        }
    }
    // Separate production symbols vs test anchors
    const prodSorted = [...candidates.values()]
        .filter((c) => !isTestPath(c.sym.path))
        .sort((a, b) => b.score - a.score || b.sym.pagerank - a.sym.pagerank || a.sym.id.localeCompare(b.sym.id));
    // Avoid dumping a huge container class/struct when specific methods inside it matched
    const chosenProd = [];
    for (const cand of prodSorted) {
        const span = cand.sym.lineEnd - cand.sym.lineStart + 1;
        if (span > 60 &&
            (cand.sym.kind === "class" || cand.sym.kind === "struct" || cand.sym.kind === "interface") &&
            prodSorted.some((other) => isParentContainer(cand.sym, other.sym))) {
            continue;
        }
        chosenProd.push(cand);
        if (chosenProd.length >= maxSymbols)
            break;
    }
    // Collect up to 2 relevant test file/symbol coordinates (explicitly mentioned test files first)
    const testAnchors = [];
    if (input.includeTests !== false) {
        const testSeen = new Set();
        const testHits = [...candidates.values()]
            .filter((c) => isTestPath(c.sym.path))
            .sort((a, b) => b.score - a.score || a.sym.path.localeCompare(b.sym.path));
        for (const mp of mentionedFiles) {
            if (!isTestPath(mp) || testSeen.has(mp))
                continue;
            testSeen.add(mp);
            const topInFile = testHits.find((th) => th.sym.path === mp);
            if (topInFile) {
                testAnchors.push({
                    path: topInFile.sym.path,
                    name: topInFile.sym.name,
                    lineStart: topInFile.sym.lineStart,
                    lineEnd: topInFile.sym.lineEnd,
                });
            }
            else {
                const tf = allLiveFiles.find((lf) => lf.path === mp);
                testAnchors.push({ path: mp, name: "(test file)", lineStart: 1, lineEnd: tf?.lineCount ?? 1 });
            }
            if (testAnchors.length >= 2)
                break;
        }
        if (testAnchors.length < 2) {
            for (const th of testHits) {
                if (testSeen.has(th.sym.path))
                    continue;
                testSeen.add(th.sym.path);
                testAnchors.push({
                    path: th.sym.path,
                    name: th.sym.name,
                    lineStart: th.sym.lineStart,
                    lineEnd: th.sym.lineEnd,
                });
                if (testAnchors.length >= 2)
                    break;
            }
        }
        if (testAnchors.length < 2 && chosenProd.length > 0) {
            const topBase = chosenProd[0].sym.path.replace(/\.(ts|tsx|js|jsx|py|go|rs)$/, "");
            const stemName = topBase.split("/").pop() ?? "";
            for (const f of allLiveFiles) {
                if (!isTestPath(f.path) || testSeen.has(f.path))
                    continue;
                if (stemName && f.path.toLowerCase().includes(stemName.toLowerCase())) {
                    testSeen.add(f.path);
                    testAnchors.push({ path: f.path, name: "(test file)", lineStart: 1, lineEnd: f.lineCount });
                    if (testAnchors.length >= 2)
                        break;
                }
            }
        }
    }
    // Pack selected symbols strictly within remaining UTF-8 budget with session read_ledger dedup
    const ledger = input.sessionId ? store.getReadLedger(input.sessionId) : [];
    const headerLine = `[codemesh auto-context tx:${txId} | ${chosenProd.length} symbol(s)${effectiveSinceTx !== undefined ? ` | since tx:${effectiveSinceTx}` : ""}]`;
    const anchorsHeadingBytes = utf8Bytes("\n\n# Relevant Anchors");
    const testSectionLines = testAnchors.length > 0
        ? ["", "# Relevant Tests", ...testAnchors.map((t) => `- ${t.path}:L${t.lineStart}-${t.lineEnd} (${t.name})`)]
        : [];
    const testSectionBytes = testSectionLines.length > 0 ? utf8Bytes(testSectionLines.join("\n")) + 1 : 0;
    const headerReserve = utf8Bytes(headerLine) + anchorsHeadingBytes + 2;
    let remaining = Math.max(0, budget - diffBudgetUsed - headerReserve - testSectionBytes);
    const symbols = [];
    const pendingReads = [];
    for (let i = 0; i < chosenProd.length; i++) {
        const c = chosenProd[i];
        const txFile = store.getFile(c.sym.path, txId);
        const fileHash = txFile?.fileHash ?? c.sym.bodyHash;
        const reasons = [...c.reasons].slice(0, 3);
        const reasonTag = reasons.length > 0 ? ` [${reasons.join(", ")}]` : "";
        const covered = input.sessionId
            ? findCoveringRead(ledger, c.sym.path, c.sym.lineStart, c.sym.lineEnd, fileHash)
            : null;
        if (covered) {
            const notice = `[in context: ${c.sym.path}:L${c.sym.lineStart}-${c.sym.lineEnd} (unchanged since tx:${covered.txId})]`;
            const nb = utf8Bytes(`${notice}${reasonTag}`) + 1;
            if (nb <= remaining || symbols.length === 0) {
                symbols.push({
                    symbolId: c.sym.id,
                    path: c.sym.path,
                    name: c.sym.name,
                    lineStart: c.sym.lineStart,
                    lineEnd: c.sym.lineEnd,
                    deliveredStart: c.sym.lineStart,
                    deliveredEnd: c.sym.lineEnd,
                    score: c.score,
                    reasons,
                    inSession: true,
                    excerpt: notice,
                    clipped: false,
                });
                remaining -= nb;
            }
            continue;
        }
        const sliced = readNumberedSlice(projectRoot, c.sym.path, c.sym.lineStart, c.sym.lineEnd, MAX_LINES_PER_SYMBOL);
        if (!sliced)
            continue;
        // Reserve exact formatted header bytes (using widest possible line numbers) + trailer room
        const worstHeader = `### ${c.sym.path}:L${sliced.deliveredStart}-${c.sym.lineEnd} (${c.sym.name})${reasonTag}`;
        const headerBytes = utf8Bytes(worstHeader) + 1;
        const clipTrailer = `\n... [clipped; codemesh read ${c.sym.path}:L${c.sym.lineEnd}-${c.sym.lineEnd}]`;
        const clipReserve = utf8Bytes(clipTrailer);
        if (remaining < headerBytes + 24 && symbols.length > 0)
            break;
        const keptLines = [];
        let used = headerBytes;
        let lineClipped = sliced.clipped;
        for (let li = 0; li < sliced.lines.length; li++) {
            const ln = sliced.lines[li];
            const lb = utf8Bytes(ln) + 1;
            const moreLinesAfter = li < sliced.lines.length - 1 || sliced.clipped;
            const needed = used + lb + (moreLinesAfter ? clipReserve : 0);
            if (needed > remaining) {
                lineClipped = true;
                break;
            }
            keptLines.push(ln);
            used += lb;
        }
        if (keptLines.length === 0)
            continue;
        const deliveredEnd = sliced.deliveredStart + keptLines.length - 1;
        const excerpt = keptLines.join("\n") +
            (lineClipped ? `\n... [clipped; codemesh read ${c.sym.path}:L${deliveredEnd + 1}-${c.sym.lineEnd}]` : "");
        const actualHeader = `### ${c.sym.path}:L${sliced.deliveredStart}-${deliveredEnd} (${c.sym.name})${reasonTag}`;
        const actualBytes = utf8Bytes(actualHeader) + 1 + utf8Bytes(excerpt) + 1;
        symbols.push({
            symbolId: c.sym.id,
            path: c.sym.path,
            name: c.sym.name,
            lineStart: c.sym.lineStart,
            lineEnd: c.sym.lineEnd,
            deliveredStart: sliced.deliveredStart,
            deliveredEnd,
            score: c.score,
            reasons,
            inSession: false,
            excerpt,
            clipped: lineClipped,
        });
        remaining -= actualBytes;
        if (input.sessionId) {
            pendingReads.push({
                path: c.sym.path,
                name: c.sym.name,
                deliveredStart: sliced.deliveredStart,
                deliveredEnd,
                fileHash,
            });
        }
    }
    const out = {
        txId,
        sessionId: input.sessionId,
        sinceTx: effectiveSinceTx,
        diff,
        diffText,
        symbols,
        testAnchors,
        signals,
        budget,
        bytesUsed: 0,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
    const formatted = formatSelectedContext(out, budget);
    out.bytesUsed = utf8Bytes(formatted);
    // Defer read_ledger recording until AFTER final formatting so clipped/trimmed lines are never recorded
    if (input.sessionId && pendingReads.length > 0) {
        const trimmed = formatted.endsWith("... [auto-context trimmed to budget]");
        if (!trimmed) {
            for (const pr of pendingReads) {
                store.recordRead({
                    sessionId: input.sessionId,
                    path: pr.path,
                    lineStart: pr.deliveredStart,
                    lineEnd: pr.deliveredEnd,
                    txId,
                    bodyHash: pr.fileHash,
                });
            }
        }
        else {
            const fmtLines = formatted.split("\n");
            for (const pr of pendingReads) {
                const prefix = `### ${pr.path}:L${pr.deliveredStart}-${pr.deliveredEnd} (${pr.name})`;
                const idx = fmtLines.findIndex((l) => l === prefix || l.startsWith(prefix + " ["));
                if (idx === -1)
                    continue;
                let survStart = null;
                let survEnd = null;
                for (let k = idx + 1; k < fmtLines.length; k++) {
                    const line = fmtLines[k];
                    if (line.startsWith("### ") || line.startsWith("# ") || line.startsWith("... ["))
                        break;
                    const lm = line.match(/^(\d+): /);
                    if (lm) {
                        const num = Number(lm[1]);
                        if (survStart === null)
                            survStart = num;
                        survEnd = num;
                    }
                }
                if (survStart !== null && survEnd !== null && survEnd >= survStart) {
                    store.recordRead({
                        sessionId: input.sessionId,
                        path: pr.path,
                        lineStart: survStart,
                        lineEnd: survEnd,
                        txId,
                        bodyHash: pr.fileHash,
                    });
                }
            }
        }
    }
    return out;
}
export function formatSelectedContext(out, maxBytes = out.budget) {
    const lines = [
        `[codemesh auto-context tx:${out.txId} | ${out.symbols.length} symbol(s)${out.sinceTx !== undefined ? ` | since tx:${out.sinceTx}` : ""}]`,
    ];
    if (out.diffText) {
        lines.push("", "# Recent MVCC Changes", out.diffText);
    }
    if (out.symbols.length > 0) {
        lines.push("", "# Relevant Anchors");
        for (const s of out.symbols) {
            const reasonTag = s.reasons.length > 0 ? ` [${s.reasons.join(", ")}]` : "";
            if (s.inSession) {
                lines.push(`${s.excerpt}${reasonTag}`);
            }
            else {
                lines.push(`### ${s.path}:L${s.deliveredStart}-${s.deliveredEnd} (${s.name})${reasonTag}`);
                lines.push(s.excerpt);
            }
        }
    }
    if (out.testAnchors.length > 0) {
        lines.push("", "# Relevant Tests");
        for (const t of out.testAnchors) {
            lines.push(`- ${t.path}:L${t.lineStart}-${t.lineEnd} (${t.name})`);
        }
    }
    const full = lines.join("\n");
    if (utf8Bytes(full) <= maxBytes)
        return full;
    const flat = full.split("\n");
    const kept = [];
    let used = 0;
    const trailer = "... [auto-context trimmed to budget]";
    const limit = Math.max(80, maxBytes - utf8Bytes(trailer) - 2);
    for (const line of flat) {
        const b = utf8Bytes(line) + 1;
        if (used + b > limit) {
            kept.push(trailer);
            break;
        }
        kept.push(line);
        used += b;
    }
    return kept.join("\n");
}
/**
 * Link top 1-2 failure locations from a compressed observation directly to
 * their enclosing source symbol (or ±12 lines around the failing line).
 */
export function linkFailureContext(store, sync, projectRoot, failureGroups, maxBytes = 1200) {
    if (failureGroups.length === 0)
        return null;
    const txId = sync.ensureSynced();
    const liveFiles = store.getFiles(txId);
    const parts = [];
    let used = 0;
    const seen = new Set();
    for (const g of failureGroups) {
        if (parts.length >= 2)
            break;
        let rawLoc = g.location.trim();
        let line = g.line;
        const lineMatch = rawLoc.match(/^(.+):(\d+)$/);
        if (lineMatch) {
            rawLoc = lineMatch[1];
            if (!line)
                line = Number(lineMatch[2]);
        }
        const clean = rawLoc.replace(/^(\.\/)+/, "");
        const file = liveFiles.find((f) => f.path === clean || f.path.endsWith("/" + clean));
        if (!file)
            continue;
        const key = `${file.path}:${line ?? 0}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        const enclosing = line ? store.findEnclosingSymbol(file.path, line, txId) : null;
        const start = enclosing ? enclosing.lineStart : Math.max(1, (line ?? 1) - 12);
        const end = enclosing ? enclosing.lineEnd : (line ?? 1) + 12;
        const sliced = readNumberedSlice(projectRoot, file.path, start, end, 24);
        if (!sliced)
            continue;
        const label = enclosing
            ? `${file.path}:L${sliced.deliveredStart}-${sliced.deliveredEnd} (${enclosing.name})`
            : `${file.path}:L${sliced.deliveredStart}-${sliced.deliveredEnd}`;
        const block = `### Failing Source: ${label}\n${sliced.lines.join("\n")}`;
        const b = utf8Bytes(block) + 2;
        if (used + b > maxBytes) {
            if (parts.length > 0)
                break;
            const room = Math.max(120, maxBytes - 48);
            parts.push(Buffer.from(block, "utf-8").subarray(0, room).toString("utf-8") + "\n... [clipped]");
            break;
        }
        parts.push(block);
        used += b;
    }
    return parts.length > 0 ? parts.join("\n\n") : null;
}
//# sourceMappingURL=selector.js.map