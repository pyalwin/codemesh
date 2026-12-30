/**
 * `codemesh_graph` — Multi-hop relational traversal over typed MVCC edges
 * (`calls`, `extends`, `imports`, `co_changes`) with explicit confidence tags
 * (`resolved` vs `inferred`) and exact `file:Lstart-Lend` coordinates at every hop.
 */
import { isTestPath } from "../indexer/call-binder.js";
function isOverloadStub(sym) {
    const sig = sym.signature.trim();
    if (sig.startsWith("@overload"))
        return true;
    if (sig.endsWith("...") || sig.endsWith(";"))
        return true;
    return false;
}
/**
 * When multiple symbols share the exact same `(path, name)` (e.g. Python `@overload`
 * stubs + concrete `def`, or TypeScript function overload signatures + implementation),
 * pick the unique concrete implementation automatically instead of forcing an extra
 * disambiguation round-trip.
 */
function disambiguateSameFileOverloads(candidates) {
    if (candidates.length <= 1)
        return null;
    const first = candidates[0];
    if (!candidates.every((c) => c.path === first.path && c.name === first.name))
        return null;
    const concrete = candidates.filter((c) => !isOverloadStub(c));
    if (concrete.length === 1) {
        return { sym: concrete[0], skipped: candidates.length - 1 };
    }
    // Fallback: if all have similar signatures (e.g. decorator not on signature line),
    // check if one has a real multi-line body while the others are stub-sized (<= 4 lines).
    const bySpan = [...candidates].sort((a, b) => (b.lineEnd - b.lineStart) - (a.lineEnd - a.lineStart));
    const largestSpan = bySpan[0].lineEnd - bySpan[0].lineStart;
    const secondSpan = bySpan[1].lineEnd - bySpan[1].lineStart;
    if (largestSpan >= 4 && secondSpan <= 3 && largestSpan >= secondSpan * 2) {
        return { sym: bySpan[0], skipped: candidates.length - 1 };
    }
    return null;
}
export function resolveGraphTarget(store, rawTarget, txId, preferProd = true) {
    const t = rawTarget.trim();
    if (!t)
        return { kind: "not_found" };
    if (t.startsWith("file:")) {
        const f = store.getFile(t.slice(5), txId);
        return f ? { kind: "file", file: f } : { kind: "not_found" };
    }
    if (t.startsWith("symbol:")) {
        const s = store.getSymbolById(t, txId);
        return s ? { kind: "symbol", sym: s } : { kind: "not_found" };
    }
    const pickOrAmbiguous = (hits) => {
        if (hits.length === 1)
            return { kind: "symbol", sym: hits[0] };
        const dis = disambiguateSameFileOverloads(hits);
        if (dis)
            return { kind: "symbol", sym: dis.sym, overloadsSkipped: dis.skipped };
        if (preferProd) {
            const prodHits = hits.filter((h) => !isTestPath(h.path));
            if (prodHits.length === 1)
                return { kind: "symbol", sym: prodHits[0] };
            if (prodHits.length > 1) {
                const prodDis = disambiguateSameFileOverloads(prodHits);
                if (prodDis)
                    return { kind: "symbol", sym: prodDis.sym, overloadsSkipped: prodDis.skipped };
            }
        }
        const sorted = [...hits].sort((a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || a.path.localeCompare(b.path) || a.lineStart - b.lineStart);
        return { kind: "ambiguous", candidates: sorted };
    };
    // Exact file path?
    const clean = t.replace(/^(\.\/)+/, "");
    const asFile = store.getFile(clean, txId);
    if (asFile)
        return { kind: "file", file: asFile };
    // `path:Symbol` shorthand?
    const colon = clean.indexOf(":");
    if (colon > 0) {
        const p = clean.slice(0, colon);
        const name = clean.slice(colon + 1);
        const hits = store.getSymbols({ asOfTx: txId, path: p, name });
        if (hits.length > 0)
            return pickOrAmbiguous(hits);
        const leafHits = store.getSymbols({ asOfTx: txId, path: p, leafName: name });
        if (leafHits.length > 0)
            return pickOrAmbiguous(leafHits);
    }
    // Exact qualified symbol name?
    const byName = store.getSymbols({ asOfTx: txId, name: t });
    if (byName.length > 0)
        return pickOrAmbiguous(byName);
    // Exact leaf symbol name?
    const byLeaf = store.getSymbols({ asOfTx: txId, leafName: t });
    if (byLeaf.length > 0)
        return pickOrAmbiguous(byLeaf);
    return { kind: "not_found" };
}
function extractCallSites(data) {
    if (!data)
        return undefined;
    if (Array.isArray(data.callsites) && data.callsites.length > 0) {
        const sites = [];
        for (const raw of data.callsites) {
            if (raw && typeof raw === "object" && typeof raw.line === "number") {
                const s = raw;
                sites.push({
                    line: s.line,
                    ...(typeof s.condition === "string" && s.condition ? { condition: s.condition } : {}),
                });
            }
        }
        if (sites.length > 0)
            return sites;
    }
    if (typeof data.line === "number") {
        return [{ line: data.line }];
    }
    return undefined;
}
export function queryGraph(store, sync, input) {
    const txId = input.asOfTx !== undefined ? input.asOfTx : sync.ensureSynced();
    if (input.sessionId)
        store.touchSession(input.sessionId, txId);
    const direction = input.direction ?? "both";
    const requestedDepth = input.depth ?? 2;
    const maxDepth = Math.max(1, Math.min(3, requestedDepth));
    const clampedDepthFrom = requestedDepth > 3 ? requestedDepth : undefined;
    const resolved = resolveGraphTarget(store, input.target, txId, input.includeTests !== true);
    if (resolved.kind === "not_found") {
        return { txId, status: "not_found", target: input.target, outgoing: [], incoming: [], coChanges: [] };
    }
    if (resolved.kind === "ambiguous") {
        return {
            txId,
            status: "ambiguous",
            target: input.target,
            ambiguousCandidates: resolved.candidates.slice(0, 12).map((s) => ({
                id: s.id,
                path: s.path,
                name: s.name,
                kind: s.kind,
                lineStart: s.lineStart,
                lineEnd: s.lineEnd,
            })),
            outgoing: [],
            incoming: [],
            coChanges: [],
        };
    }
    const rootId = resolved.kind === "file" ? `file:${resolved.file.path}` : resolved.sym.id;
    const rootPath = resolved.kind === "file" ? resolved.file.path : resolved.sym.path;
    const includeTests = input.includeTests ?? isTestPath(rootPath);
    const expandInferred = input.expandInferred ?? false;
    const allowedTypes = input.edgeTypes && input.edgeTypes.length > 0
        ? input.edgeTypes
        : resolved.kind === "file"
            ? ["imports", "calls"]
            : ["calls", "extends"];
    const describeNode = (nodeId) => {
        if (nodeId.startsWith("file:")) {
            const p = nodeId.slice(5);
            const f = store.getFile(p, txId);
            if (!f)
                return null;
            return { path: f.path, name: f.path, kind: "file", lineStart: 1, lineEnd: f.lineCount };
        }
        const s = store.getSymbolById(nodeId, txId);
        if (!s)
            return null;
        return {
            path: s.path,
            name: s.name,
            kind: s.kind,
            lineStart: s.lineStart,
            lineEnd: s.lineEnd,
            signature: s.signature,
        };
    };
    const omittedTestNodes = new Set();
    const traverse = (dir) => {
        const hops = [];
        const visited = new Set([rootId]);
        let frontier = [{ id: rootId, pathConfidence: "resolved" }];
        const MAX_HOPS = 40;
        for (let d = 1; d <= maxDepth && frontier.length > 0 && hops.length < MAX_HOPS; d++) {
            const nextFrontier = [];
            for (const cur of frontier) {
                const edges = dir === "out"
                    ? store.getEdges({ asOfTx: txId, fromId: cur.id, types: allowedTypes })
                    : store.getEdges({ asOfTx: txId, toId: cur.id, types: allowedTypes });
                // Prioritize production neighbors before test neighbors, then `resolved` before `inferred`, then call line order
                edges.sort((a, b) => {
                    const aTest = isTestPath(dir === "out" ? a.toPath : a.fromPath) ? 1 : 0;
                    const bTest = isTestPath(dir === "out" ? b.toPath : b.fromPath) ? 1 : 0;
                    if (aTest !== bTest)
                        return aTest - bTest;
                    if (a.confidence !== b.confidence)
                        return a.confidence === "resolved" ? -1 : 1;
                    const aLine = typeof a.data?.line === "number" ? a.data.line : Number.MAX_SAFE_INTEGER;
                    const bLine = typeof b.data?.line === "number" ? b.data.line : Number.MAX_SAFE_INTEGER;
                    if (aLine !== bLine)
                        return aLine - bLine;
                    return a.id.localeCompare(b.id);
                });
                for (const e of edges) {
                    const neighborId = dir === "out" ? e.toId : e.fromId;
                    const neighborPath = dir === "out" ? e.toPath : e.fromPath;
                    if (!includeTests && isTestPath(neighborPath)) {
                        omittedTestNodes.add(`${dir}:${neighborId}`);
                        continue;
                    }
                    if (visited.has(neighborId))
                        continue;
                    const info = describeNode(neighborId);
                    if (!info)
                        continue;
                    visited.add(neighborId);
                    // Propagate confidence along the entire path: anything reached via an inferred ancestor is inferred
                    const effectiveConfidence = cur.pathConfidence === "inferred" || e.confidence === "inferred" ? "inferred" : "resolved";
                    const callsites = extractCallSites(e.data);
                    hops.push({
                        depth: d,
                        direction: dir,
                        edgeType: e.type,
                        confidence: effectiveConfidence,
                        fromId: cur.id,
                        nodeId: neighborId,
                        path: info.path,
                        name: info.name,
                        kind: info.kind,
                        lineStart: info.lineStart,
                        lineEnd: info.lineEnd,
                        signature: info.signature,
                        callLine: callsites?.[0]?.line ?? (typeof e.data?.line === "number" ? e.data.line : undefined),
                        ...(callsites ? { callsites } : {}),
                    });
                    // Never expand BFS through speculative inferred hops unless caller opts in
                    if (effectiveConfidence === "resolved" || expandInferred) {
                        nextFrontier.push({ id: neighborId, pathConfidence: effectiveConfidence });
                    }
                    if (hops.length >= MAX_HOPS)
                        break;
                }
                if (hops.length >= MAX_HOPS)
                    break;
            }
            frontier = nextFrontier;
        }
        return hops;
    };
    const outgoing = direction === "in" ? [] : traverse("out");
    const incoming = direction === "out" ? [] : traverse("in");
    // Always include file-level git co-changes as bonus structural context
    const coEdges = [
        ...store.getEdges({ asOfTx: txId, fromId: `file:${rootPath}`, types: ["co_changes"] }),
        ...store.getEdges({ asOfTx: txId, toId: `file:${rootPath}`, types: ["co_changes"] }),
    ];
    const coChanges = coEdges
        .map((e) => ({
        path: e.fromPath === rootPath ? e.toPath : e.fromPath,
        count: Number(e.data?.count ?? 0),
        confidence: Number(e.data?.confidence ?? 0),
    }))
        .sort((a, b) => b.count - a.count || b.confidence - a.confidence)
        .slice(0, 6);
    const notes = store.listResolvedNotes({ targetId: rootId, asOfTx: txId });
    return {
        txId,
        status: "ok",
        target: input.target,
        ...(clampedDepthFrom !== undefined ? { clampedDepthFrom } : {}),
        ...(resolved.kind === "symbol" && resolved.overloadsSkipped ? { overloadsSkipped: resolved.overloadsSkipped } : {}),
        ...(omittedTestNodes.size > 0 ? { omittedTestHops: omittedTestNodes.size } : {}),
        root: resolved.kind === "file"
            ? {
                id: rootId,
                path: resolved.file.path,
                name: resolved.file.path,
                kind: "file",
                lineStart: 1,
                lineEnd: resolved.file.lineCount,
                notes,
            }
            : {
                id: rootId,
                path: resolved.sym.path,
                name: resolved.sym.name,
                kind: resolved.sym.kind,
                lineStart: resolved.sym.lineStart,
                lineEnd: resolved.sym.lineEnd,
                signature: resolved.sym.signature,
                notes,
            },
        outgoing,
        incoming,
        coChanges,
    };
}
//# sourceMappingURL=graph.js.map