/**
 * Deterministic multi-framework observation compressor (zero LLM calls).
 *
 * Compresses bulky command/test/build/diff outputs into bounded structured
 * summaries (~1-2 KB max) while keeping the complete raw text archived in
 * SQLite under an `obs-XXXX` handle for exact on-demand retrieval.
 */
import { OBS_ID_PLACEHOLDER, } from "../engine/types.js";
const DEFAULT_MAX_SUMMARY_BYTES = 2200;
const ANSI_REGEX = /\x1b\[[0-9;]*[A-Za-z]/g;
function stripAnsi(text) {
    return text.replace(ANSI_REGEX, "");
}
function truncateUtf8(str, maxBytes) {
    if (Buffer.byteLength(str, "utf-8") <= maxBytes)
        return str;
    if (maxBytes <= 3)
        return str.slice(0, Math.max(0, maxBytes));
    let lo = 0;
    let hi = str.length;
    const target = maxBytes - 3;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Buffer.byteLength(str.slice(0, mid), "utf-8") <= target)
            lo = mid;
        else
            hi = mid - 1;
    }
    return str.slice(0, lo) + "...";
}
function clipLine(line, maxChars = 140) {
    const clean = line.replace(/\s+/g, " ").trim();
    return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 3) + "...";
}
// Quiet pytest replaces the equals-delimited banner with a final counts line.
// Anchor to the last line so assertion samples and nested pytester runs cannot win.
const quietPytest = /(?:^|\n)((?:\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?|retried)(?:, )?)+) in [\d.]+s(?: \([\d:]+\))?\s*$/i;
function detectKind(clean, command, explicit) {
    if (explicit)
        return explicit;
    if (quietPytest.test(clean))
        return "test_run";
    const cmd = (command ?? "").toLowerCase();
    if (/\b(pytest|vitest|jest|mocha|go test|cargo test|unittest|rspec|phpunit)\b/.test(cmd) ||
        /={3,}\s+.*?\b(passed|failed|error|errors)\b.*?\s+in\s+[\d.]+s\s+={3,}/i.test(clean) ||
        /test result:\s+(ok|FAILED)\.\s+\d+\s+passed/i.test(clean) ||
        /^\s*---\s+(PASS|FAIL):\s+\S+/m.test(clean) ||
        /^\s*Test Files\s+\d+/m.test(clean)) {
        return "test_run";
    }
    if (/\b(tsc|eslint|cargo build|cargo check|go build|go vet|npm run build|make|gcc|javac)\b/.test(cmd) ||
        /error TS\d+:/m.test(clean) ||
        /^error\[E\d+\]:/m.test(clean)) {
        return "build";
    }
    if (/^diff --git /m.test(clean) || (cmd.startsWith("git diff") && /^@@ /m.test(clean))) {
        return "diff";
    }
    if (command)
        return "command";
    return "generic";
}
function parsePytest(clean) {
    const summaryRe = /=+\s+([^=\n]*\b(?:\d+\s+(?:passed|failed|error|errors|skipped|xfailed|xpassed|deselected|warnings?))\b[^=\n]*?)(?:\s+in\s+[\d.]+s)?\s*=+/gi;
    const matches = [...clean.matchAll(summaryRe)];
    const quiet = clean.match(quietPytest);
    const hasPytestMarkers = quiet !== null ||
        matches.length > 0 ||
        /^\s*(?:FAILED|ERROR)\s+\S+::\S+/m.test(clean) ||
        /short test summary info/i.test(clean);
    if (!hasPytestMarkers)
        return null;
    const lastSummary = quiet?.[1] ?? matches.at(-1)?.[1] ?? "";
    const extractCount = (re) => {
        const m = lastSummary.match(re);
        return m ? Number(m[1]) : undefined;
    };
    let passed = extractCount(/(\d+)\s+passed/i);
    let failed = extractCount(/(\d+)\s+failed/i);
    let skipped = extractCount(/(\d+)\s+skipped/i);
    let errors = extractCount(/(\d+)\s+errors?/i);
    const lines = clean.split(/\r?\n/);
    const groupMap = new Map();
    const addGroup = (location, category, sample, line) => {
        const key = `${location}::${category}`;
        const existing = groupMap.get(key);
        if (existing) {
            existing.count += 1;
        }
        else {
            groupMap.set(key, { location, count: 1, category, sample: clipLine(sample, 130), line });
        }
    };
    let parsedFailLines = 0;
    let parsedErrLines = 0;
    let lastTestLocation = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const shortMatch = line.match(/^(FAILED|ERROR)\s+([^:\s]+)(?:::(\S+))?(?:\s+-\s+(.+))?$/);
        if (shortMatch) {
            const kindTag = shortMatch[1];
            const location = shortMatch[2];
            const testName = shortMatch[3] ?? "";
            const rest = shortMatch[4] ?? "";
            const errClass = rest.match(/^([A-Za-z_][\w.]*(?:Error|Exception|Failure|Warning))\b/)?.[1];
            const category = errClass ?? (kindTag === "ERROR" ? "collection_error" : "assertion_failure");
            const sample = testName ? (rest ? `${testName}: ${rest}` : testName) : rest || line;
            addGroup(location, category, sample);
            if (kindTag === "FAILED")
                parsedFailLines += 1;
            else
                parsedErrLines += 1;
            continue;
        }
        const headerMatch = line.match(/^_{3,}\s+(.+?)\s+_{3,}$/);
        if (headerMatch) {
            lastTestLocation = headerMatch[1].trim();
            continue;
        }
        // Track line numbers in traceback sections when no short test summary exists
        if (lastTestLocation && /^\s*E\s+(AssertionError|TypeError|ValueError|KeyError|AttributeError|RuntimeError|Exception)\b/.test(line)) {
            const cat = line.match(/^\s*E\s+([A-Za-z_]\w+)/)?.[1] ?? "failure";
            if (!lines.some((l) => /^(FAILED|ERROR)\s+\S+/.test(l))) {
                addGroup(lastTestLocation, cat, line.replace(/^\s*E\s+/, ""));
            }
            lastTestLocation = null;
        }
    }
    if (failed === undefined && parsedFailLines > 0)
        failed = parsedFailLines;
    if (errors === undefined && parsedErrLines > 0)
        errors = parsedErrLines;
    const hasFailures = (failed ?? 0) > 0 || (errors ?? 0) > 0 || groupMap.size > 0;
    const status = (errors ?? 0) > 0 && (failed ?? 0) === 0
        ? "error"
        : hasFailures
            ? "failed"
            : passed !== undefined
                ? "passed"
                : "unknown";
    const failureGroups = [...groupMap.values()].sort((a, b) => b.count - a.count || a.location.localeCompare(b.location));
    return {
        kind: "test_run",
        framework: "pytest",
        status,
        ...(passed !== undefined ? { passed } : {}),
        ...(failed !== undefined ? { failed } : {}),
        ...(skipped !== undefined ? { skipped } : {}),
        ...(errors !== undefined ? { errors } : {}),
        failureGroups,
        archiveRef: OBS_ID_PLACEHOLDER,
    };
}
function parseVitestOrJest(clean) {
    const vitestTests = clean.match(/^\s*Tests\s+(.*)$/m);
    const jestTests = clean.match(/^\s*Tests:\s+(.*)$/m);
    const hasFailHeader = /^\s*(?:FAIL|❯)\s+\S+\.(?:test|spec)\.\w+/m.test(clean);
    if (!vitestTests && !jestTests && !hasFailHeader)
        return null;
    const isVitest = Boolean(vitestTests) || /❯/.test(clean) || /Test Files\s+/m.test(clean);
    const summaryLine = (vitestTests?.[1] ?? jestTests?.[1] ?? "").replace(/\(.*?\)/g, "");
    const extract = (re) => {
        const m = summaryLine.match(re);
        return m ? Number(m[1]) : undefined;
    };
    const passed = extract(/(\d+)\s+passed/i);
    const failed = extract(/(\d+)\s+failed/i);
    const skipped = extract(/(\d+)\s+(?:skipped|todo)/i);
    const lines = clean.split(/\r?\n/);
    const groupMap = new Map();
    let currentFile = null;
    let currentTest = null;
    for (const line of lines) {
        const failMatch = line.match(/^\s*(?:FAIL|❯)\s+([^\s>]+(?:\.(?:test|spec)\.\w+))(?:\s*>\s*(.+))?$/);
        if (failMatch) {
            currentFile = failMatch[1];
            currentTest = failMatch[2]?.trim() ?? null;
            if (currentTest) {
                const key = `${currentFile}::failed`;
                const existing = groupMap.get(key);
                if (existing)
                    existing.count += 1;
                else
                    groupMap.set(key, { location: currentFile, count: 1, category: "test_failure", sample: clipLine(currentTest) });
            }
            continue;
        }
        const errMatch = line.match(/^\s*([A-Za-z]*Error|AssertionError):\s+(.+)$/);
        if (errMatch && currentFile) {
            const cat = errMatch[1];
            const key = `${currentFile}::${cat}`;
            const existing = groupMap.get(key);
            if (existing) {
                existing.count += 1;
            }
            else {
                // Replace generic test_failure placeholder for the same file if present
                groupMap.delete(`${currentFile}::failed`);
                const prefix = currentTest ? `${currentTest}: ` : "";
                groupMap.set(key, { location: currentFile, count: 1, category: cat, sample: clipLine(`${prefix}${errMatch[1]}: ${errMatch[2]}`) });
            }
            currentTest = null;
        }
    }
    const failureGroups = [...groupMap.values()].sort((a, b) => b.count - a.count || a.location.localeCompare(b.location));
    const status = (failed ?? 0) > 0 || failureGroups.length > 0 ? "failed" : passed !== undefined ? "passed" : "unknown";
    return {
        kind: "test_run",
        framework: isVitest ? "vitest" : "jest",
        status,
        ...(passed !== undefined ? { passed } : {}),
        ...(failed !== undefined ? { failed } : {}),
        ...(skipped !== undefined ? { skipped } : {}),
        failureGroups,
        archiveRef: OBS_ID_PLACEHOLDER,
    };
}
function parseGoTest(clean) {
    const hasGoLines = /^\s*---\s+(PASS|FAIL|SKIP):\s+\S+/m.test(clean) || /^(ok|FAIL)\s+\S+\s+(?:[\d.]+s|\(cached\)|\[)/m.test(clean);
    if (!hasGoLines)
        return null;
    const lines = clean.split(/\r?\n/);
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    const groupMap = new Map();
    let currentTest = null;
    let currentFailMsg = "";
    let currentLoc = null;
    for (const line of lines) {
        const passM = line.match(/^\s*---\s+PASS:\s+(\S+)/);
        if (passM) {
            passed += 1;
            currentTest = null;
            continue;
        }
        const skipM = line.match(/^\s*---\s+SKIP:\s+(\S+)/);
        if (skipM) {
            skipped += 1;
            currentTest = null;
            continue;
        }
        const failM = line.match(/^\s*---\s+FAIL:\s+(\S+)/);
        if (failM) {
            failed += 1;
            const testName = failM[1];
            const loc = currentLoc ?? testName;
            const sample = currentFailMsg ? `${testName}: ${currentFailMsg}` : testName;
            const existing = groupMap.get(loc);
            if (existing)
                existing.count += 1;
            else
                groupMap.set(loc, { location: loc, count: 1, category: "go_test_failure", sample: clipLine(sample) });
            currentTest = testName;
            currentFailMsg = "";
            currentLoc = null;
            continue;
        }
        const locM = line.match(/^\s*([^\s:]+\.go):(\d+):\s*(.+)$/);
        if (locM) {
            currentLoc = `${locM[1]}:${locM[2]}`;
            currentFailMsg = locM[3];
            continue;
        }
        const pkgFail = line.match(/^FAIL\s+(\S+)/);
        if (pkgFail && !currentTest && groupMap.size === 0) {
            groupMap.set(pkgFail[1], { location: pkgFail[1], count: 1, category: "package_fail", sample: clipLine(line) });
        }
    }
    if (failed === 0 && /^FAIL\s+\S+/m.test(clean))
        failed = Math.max(1, groupMap.size);
    const status = failed > 0 ? "failed" : "passed";
    return {
        kind: "test_run",
        framework: "go test",
        status,
        passed,
        failed,
        ...(skipped > 0 ? { skipped } : {}),
        failureGroups: [...groupMap.values()].sort((a, b) => b.count - a.count || a.location.localeCompare(b.location)),
        archiveRef: OBS_ID_PLACEHOLDER,
    };
}
function parseCargoTest(clean) {
    const resultMatches = [...clean.matchAll(/test result:\s+(ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/gi)];
    if (resultMatches.length === 0)
        return null;
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let anyFailed = false;
    for (const m of resultMatches) {
        if (m[1].toUpperCase() === "FAILED")
            anyFailed = true;
        passed += Number(m[2]);
        failed += Number(m[3]);
        skipped += Number(m[4]);
    }
    const lines = clean.split(/\r?\n/);
    const groupMap = new Map();
    let inFailures = false;
    let pendingTest = null;
    for (const line of lines) {
        const panicM = line.match(/^thread '([^']+)' panicked at ([^:\s]+):(\d+)(?::\d+)?:/);
        if (panicM) {
            const testName = panicM[1];
            const file = panicM[2];
            const ln = Number(panicM[3]);
            pendingTest = testName;
            groupMap.set(file, {
                location: file,
                count: (groupMap.get(file)?.count ?? 0) + 1,
                category: "panic",
                sample: clipLine(`${testName} (${file}:${ln})`),
                line: ln,
            });
            continue;
        }
        if (pendingTest && line.trim() && !line.startsWith("note:")) {
            const last = [...groupMap.values()].find((g) => g.sample.startsWith(pendingTest));
            if (last && !last.sample.includes(": ")) {
                last.sample = clipLine(`${last.sample}: ${line.trim()}`);
            }
            pendingTest = null;
        }
        if (/^failures:\s*$/.test(line)) {
            inFailures = true;
            continue;
        }
        if (inFailures && /^test result:/.test(line)) {
            inFailures = false;
            continue;
        }
        if (inFailures && /^\s{4}\S+$/.test(line) && groupMap.size === 0) {
            const name = line.trim();
            groupMap.set(name, { location: name, count: 1, category: "test_failure", sample: name });
        }
    }
    return {
        kind: "test_run",
        framework: "cargo test",
        status: anyFailed || failed > 0 ? "failed" : "passed",
        passed,
        failed,
        ...(skipped > 0 ? { skipped } : {}),
        failureGroups: [...groupMap.values()].sort((a, b) => b.count - a.count || a.location.localeCompare(b.location)),
        archiveRef: OBS_ID_PLACEHOLDER,
    };
}
function parseBuildErrors(clean) {
    const lines = clean.split(/\r?\n/);
    const groupMap = new Map();
    let totalErrors = 0;
    let framework;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // TypeScript: src/foo.ts(12,5): error TS2322: msg OR src/foo.ts:12:5 - error TS2322: msg
        const tsM = line.match(/^(.+?)\((\d+),\d+\):\s+error\s+(TS\d+):\s+(.+)$/) ??
            line.match(/^(.+?):(\d+):\d+\s+-\s+error\s+(TS\d+):\s+(.+)$/);
        if (tsM) {
            framework = "tsc";
            totalErrors += 1;
            const loc = tsM[1].trim();
            const ln = Number(tsM[2]);
            const code = tsM[3];
            const msg = tsM[4];
            const key = `${loc}::${code}`;
            const existing = groupMap.get(key);
            if (existing)
                existing.count += 1;
            else
                groupMap.set(key, { location: loc, count: 1, category: code, sample: clipLine(`L${ln}: ${msg}`), line: ln });
            continue;
        }
        // Rust: error[E0308]: message followed by `--> path:line:col`
        const rsM = line.match(/^error\[(E\d+)\]:\s+(.+)$/);
        if (rsM) {
            framework = "rustc";
            totalErrors += 1;
            const code = rsM[1];
            const msg = rsM[2];
            const next = lines[i + 1]?.match(/^\s*-->\s+([^:]+):(\d+):\d+/);
            const loc = next ? next[1].trim() : "unknown";
            const ln = next ? Number(next[2]) : undefined;
            const key = `${loc}::${code}`;
            const existing = groupMap.get(key);
            if (existing)
                existing.count += 1;
            else
                groupMap.set(key, { location: loc, count: 1, category: code, sample: clipLine(msg), line: ln });
            continue;
        }
        // Generic compiler line: path:line:col: error: message
        const genM = line.match(/^([^\s:]+):(\d+)(?::\d+)?:\s+(?:fatal )?error:\s+(.+)$/i);
        if (genM) {
            totalErrors += 1;
            const loc = genM[1];
            const ln = Number(genM[2]);
            const key = `${loc}::error`;
            const existing = groupMap.get(key);
            if (existing)
                existing.count += 1;
            else
                groupMap.set(key, { location: loc, count: 1, category: "error", sample: clipLine(`L${ln}: ${genM[3]}`), line: ln });
        }
    }
    if (totalErrors === 0)
        return null;
    return {
        kind: "build",
        ...(framework ? { framework } : {}),
        status: "error",
        errors: totalErrors,
        failureGroups: [...groupMap.values()].sort((a, b) => b.count - a.count || a.location.localeCompare(b.location)),
        archiveRef: OBS_ID_PLACEHOLDER,
    };
}
function parseDiff(clean) {
    const lines = clean.split(/\r?\n/);
    const files = [];
    let added = 0;
    let removed = 0;
    const hunks = [];
    for (const line of lines) {
        const diffM = line.match(/^diff --git a\/(\S+) b\/(\S+)/);
        if (diffM) {
            files.push(diffM[2]);
            continue;
        }
        if (line.startsWith("@@ ")) {
            if (hunks.length < 15)
                hunks.push(clipLine(line, 110));
            continue;
        }
        if (line.startsWith("+") && !line.startsWith("+++"))
            added += 1;
        else if (line.startsWith("-") && !line.startsWith("---"))
            removed += 1;
    }
    const failureGroups = files.slice(0, 12).map((f) => ({
        location: f,
        count: 1,
        category: "changed_file",
        sample: f,
    }));
    return {
        kind: "diff",
        status: "ok",
        failureGroups,
        archiveRef: OBS_ID_PLACEHOLDER,
        ...(hunks.length > 0 ? { framework: `git (+${added} -${removed})` } : {}),
    };
}
function parseGeneric(clean, kind, exitCode) {
    const status = exitCode === undefined ? "ok" : exitCode === 0 ? "ok" : "error";
    const lines = clean.split(/\r?\n/);
    const errorLines = lines.filter((l) => /\b(error|exception|traceback|fatal|failed|panic)\b/i.test(l));
    const failureGroups = [];
    if (errorLines.length > 0 && status === "error") {
        failureGroups.push({
            location: "output",
            count: errorLines.length,
            category: "error_line",
            sample: clipLine(errorLines[0], 140),
        });
    }
    return {
        kind,
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        failureGroups,
        archiveRef: OBS_ID_PLACEHOLDER,
    };
}
function renderSummary(summary, rawText, command, maxSummaryBytes) {
    const rawBytes = Buffer.byteLength(rawText, "utf-8");
    const clean = stripAnsi(rawText);
    const rawLines = clean.split(/\r?\n/);
    const budget = Math.max(300, maxSummaryBytes);
    const label = summary.framework ? `${summary.kind} [${summary.framework}]` : summary.kind;
    const headerParts = [label];
    if (command)
        headerParts.push(`(${clipLine(command, 80)})`);
    if (summary.exitCode !== undefined)
        headerParts.push(`exit:${summary.exitCode}`);
    const header = `${headerParts.join(" ")}:`;
    const archiveLine = `archive: ${OBS_ID_PLACEHOLDER} (${rawBytes}B, ${rawLines.length}L)`;
    const lines = [header];
    if (summary.status !== "unknown")
        lines.push(`  status: ${summary.status}`);
    if (summary.passed !== undefined)
        lines.push(`  passed: ${summary.passed}`);
    if (summary.failed !== undefined)
        lines.push(`  failed: ${summary.failed}`);
    if (summary.errors !== undefined)
        lines.push(`  errors: ${summary.errors}`);
    if (summary.skipped !== undefined)
        lines.push(`  skipped: ${summary.skipped}`);
    if (summary.failureGroups.length > 0) {
        lines.push("failure_groups:");
        const maxGroups = 8;
        const shown = summary.failureGroups.slice(0, maxGroups);
        for (const g of shown) {
            lines.push(`  - location: ${g.location}`);
            lines.push(`    affected: ${g.count}`);
            lines.push(`    category: ${g.category}`);
            lines.push(`    sample: ${g.sample}`);
        }
        if (summary.failureGroups.length > maxGroups) {
            lines.push(`  ... +${summary.failureGroups.length - maxGroups} more groups in archive`);
        }
    }
    else if (summary.kind === "command" || summary.kind === "generic" || summary.kind === "note") {
        const trimmed = clean.trim();
        if (trimmed.length > 0 && rawBytes <= 400 && rawLines.length <= 12) {
            lines.push("output:");
            for (const l of trimmed.split(/\r?\n/)) {
                lines.push(`  ${clipLine(l, 160)}`);
            }
        }
        else if (trimmed.length > 0) {
            const nonEmpty = rawLines.filter((l) => l.trim().length > 0);
            const head = nonEmpty.slice(0, 6);
            const tail = nonEmpty.length > 6 ? nonEmpty.slice(-6) : [];
            const omitted = Math.max(0, nonEmpty.length - head.length - tail.length);
            lines.push("excerpt:");
            for (const l of head)
                lines.push(`  ${clipLine(l, 140)}`);
            if (omitted > 0)
                lines.push(`  ... [${omitted} lines archived] ...`);
            for (const l of tail)
                lines.push(`  ${clipLine(l, 140)}`);
        }
    }
    else if (summary.kind === "build" && summary.status === "ok") {
        lines.push("  result: clean");
    }
    // Fit strictly within maxSummaryBytes while always preserving header and archive pointer.
    const archiveBytes = Buffer.byteLength(archiveLine, "utf-8") + 1;
    const bodyBudget = Math.max(120, budget - archiveBytes);
    const kept = [];
    let used = 0;
    let truncated = false;
    for (const line of lines) {
        const b = Buffer.byteLength(line, "utf-8") + 1;
        if (used + b > bodyBudget) {
            truncated = true;
            break;
        }
        kept.push(line);
        used += b;
    }
    if (truncated) {
        summary.truncated = true;
        const note = "  ... [summary truncated]";
        if (used + Buffer.byteLength(note, "utf-8") + 1 <= bodyBudget) {
            kept.push(note);
        }
    }
    kept.push(archiveLine);
    const out = kept.join("\n");
    return Buffer.byteLength(out, "utf-8") <= budget
        ? out
        : `${truncateUtf8(kept.slice(0, -1).join("\n"), Math.max(80, budget - archiveBytes))}\n${archiveLine}`;
}
export function compressObservation(input) {
    const clean = stripAnsi(input.rawText);
    const kind = detectKind(clean, input.command, input.kind);
    const maxSummaryBytes = input.maxSummaryBytes ?? DEFAULT_MAX_SUMMARY_BYTES;
    let summary = null;
    if (kind === "test_run") {
        summary = parsePytest(clean) ?? parseVitestOrJest(clean) ?? parseGoTest(clean) ?? parseCargoTest(clean);
    }
    else if (kind === "build") {
        summary = parseBuildErrors(clean);
    }
    else if (kind === "diff") {
        summary = parseDiff(clean);
    }
    if (!summary) {
        summary = parseBuildErrors(clean) ?? parseGeneric(clean, kind, input.exitCode);
    }
    if (input.command)
        summary.command = input.command;
    if (input.exitCode !== undefined) {
        summary.exitCode = input.exitCode;
        if (input.exitCode !== 0 && (summary.status === "ok" || summary.status === "passed")) {
            summary.status = "error";
        }
    }
    const summaryText = renderSummary(summary, input.rawText, input.command, maxSummaryBytes);
    return { kind: summary.kind, summaryText, summaryJson: summary };
}
//# sourceMappingURL=compressor.js.map