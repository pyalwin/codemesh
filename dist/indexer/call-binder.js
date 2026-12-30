/**
 * Import-aware, receiver-aware, and extends-aware structural edge resolver.
 *
 * Emits typed `imports`, `extends`, and `calls` edges with explicit confidence:
 * - `resolved`: proven via same-file scope, `self`/`this` + extends chain, or explicit import bindings.
 * - `inferred`: unique global match across the codebase (ambiguous globals are never blindly mislinked).
 */
import { ImportResolver } from "./import-resolver.js";
const BUILTIN_NOISE = new Set([
    // Python builtins & container/string/IO methods
    "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "isinstance",
    "issubclass", "hasattr", "getattr", "setattr", "delattr", "super", "type", "print", "range",
    "enumerate", "zip", "min", "max", "sum", "any", "all", "sorted", "reversed", "repr",
    "id", "hash", "iter", "next", "open", "format", "abs", "round", "chr", "ord", "callable",
    "append", "extend", "insert", "remove", "index", "count", "copy", "update", "setdefault",
    "items", "popitem", "discard", "union", "intersection", "difference", "issubset", "issuperset",
    "read", "readline", "readlines", "write", "writelines", "close", "seek", "tell", "flush",
    "strip", "lstrip", "rstrip", "lower", "upper", "title", "capitalize", "encode", "decode",
    "startswith", "endswith", "splitlines", "partition", "rpartition", "rsplit", "rfind", "zfill",
    // JS/TS builtins & array/string/map/console methods
    "log", "warn", "error", "info", "debug", "push", "pop", "shift", "unshift", "map",
    "filter", "reduce", "forEach", "find", "some", "every", "slice", "splice", "join",
    "split", "trim", "includes", "indexOf", "startsWith", "endsWith", "replace", "match",
    "get", "set", "has", "delete", "add", "clear", "keys", "values", "entries", "toString",
    "valueOf", "parse", "stringify", "from", "isArray", "assign", "freeze",
    "Error", "TypeError", "ValueError", "KeyError", "RuntimeError", "AttributeError",
    "Promise", "Array", "Object", "Map", "Set", "Number", "String", "Boolean", "Date",
    "RegExp", "JSON", "Math", "Buffer", "require", "fetch", "setTimeout", "clearTimeout",
    // Rust & Go common stdlib/container methods
    "clone", "unwrap", "unwrap_or", "unwrap_or_else", "expect", "is_empty", "is_some", "is_none",
    "is_ok", "is_err", "into", "as_ref", "as_mut", "as_str", "as_bytes", "into_iter", "iter_mut",
    "collect", "push_str", "to_string", "to_owned", "to_vec", "chars", "bytes", "lines", "contains",
    "Close", "Write", "Read", "Append", "Len", "Cap", "Reset", "Bytes", "WriteString", "WriteByte",
    "Println", "Printf", "Sprintf", "Errorf", "Fatalf", "Panicf",
]);
/**
 * Assign canonical, stable symbol IDs (`symbol:<path>:<qualifiedName>`).
 * Adds `@L<lineStart>` ONLY when two symbols share the same qualified name in one file,
 * so ordinary symbols keep identical IDs across line shifts for MVCC diffing.
 */
export function materializeFileSymbols(path, facts) {
    const counts = new Map();
    for (const s of facts.symbols) {
        counts.set(s.qualifiedName, (counts.get(s.qualifiedName) ?? 0) + 1);
    }
    const seen = new Map();
    return facts.symbols.map((s) => {
        const total = counts.get(s.qualifiedName) ?? 0;
        const ord = (seen.get(s.qualifiedName) ?? 0) + 1;
        seen.set(s.qualifiedName, ord);
        const suffix = total > 1 ? `@#${ord}` : "";
        return {
            id: `symbol:${path}:${s.qualifiedName}${suffix}`,
            path,
            name: s.qualifiedName,
            leafName: s.leafName,
            kind: s.kind,
            lineStart: s.lineStart,
            lineEnd: s.lineEnd,
            signature: s.signature,
            doc: s.doc,
            bodyHash: s.bodyHash,
            exported: s.exported,
            pagerank: 0,
        };
    });
}
export const BINDER_VERSION = "b2.4";
/** Identify test/spec files across TS/JS, Python, Go, Rust, Java, and C/C++. */
export function isTestPath(path) {
    const norm = path.replace(/\\/g, "/");
    if (/(^|\/)(tests?|testing|__tests__|specs?|fixtures?|testdata|benchmarks?)\//i.test(norm))
        return true;
    if (/(_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?|_test\.rs|_test\.py)$/i.test(norm))
        return true;
    const base = norm.slice(norm.lastIndexOf("/") + 1);
    if (/^test_.*\.py$/i.test(base) || /^Test[A-Z].*\.java$/.test(base))
        return true;
    return false;
}
export function languageFamilyForPath(path) {
    const dot = path.lastIndexOf(".");
    const ext = dot === -1 ? "" : path.slice(dot).toLowerCase();
    if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext))
        return "jsts";
    if ([".py", ".pyi"].includes(ext))
        return "python";
    if (ext === ".go")
        return "go";
    if (ext === ".rs")
        return "rust";
    if (ext === ".java")
        return "java";
    if ([".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh"].includes(ext))
        return "ccpp";
    return ext;
}
export class InMemorySymbolLookup {
    byPath;
    globalByLangAndName = new Map();
    globalMethodsByLangAndLeaf = new Map();
    globalClassesByLangAndName = new Map();
    prodByLangAndName = new Map();
    prodMethodsByLangAndLeaf = new Map();
    prodClassesByLangAndName = new Map();
    constructor(allSymbolsByPath) {
        this.byPath = allSymbolsByPath;
        const record = (map, key, sym) => {
            const prev = map.get(key);
            map.set(key, prev === undefined ? sym : "AMBIGUOUS");
        };
        for (const [path, syms] of allSymbolsByPath) {
            const fam = languageFamilyForPath(path);
            const isTest = isTestPath(path);
            for (const s of syms) {
                const k1 = `${fam}:${s.name}`;
                record(this.globalByLangAndName, k1, s);
                if (!isTest)
                    record(this.prodByLangAndName, k1, s);
                if (s.kind === "method") {
                    const km = `${fam}:${s.leafName}`;
                    record(this.globalMethodsByLangAndLeaf, km, s);
                    if (!isTest)
                        record(this.prodMethodsByLangAndLeaf, km, s);
                }
                if (s.kind === "class" || s.kind === "interface" || s.kind === "struct") {
                    const kc = `${fam}:${s.leafName}`;
                    record(this.globalClassesByLangAndName, kc, s);
                    if (!isTest)
                        record(this.prodClassesByLangAndName, kc, s);
                }
            }
        }
    }
    getByPath(path) {
        return this.byPath.get(path) ?? [];
    }
    findUniqueByName(langFam, name, excludeTests = false) {
        const map = excludeTests ? this.prodByLangAndName : this.globalByLangAndName;
        const g = map.get(`${langFam}:${name}`);
        return g && g !== "AMBIGUOUS" ? g : null;
    }
    findUniqueMethodByLeaf(langFam, leaf, excludeTests = false) {
        const map = excludeTests ? this.prodMethodsByLangAndLeaf : this.globalMethodsByLangAndLeaf;
        const g = map.get(`${langFam}:${leaf}`);
        return g && g !== "AMBIGUOUS" ? g : null;
    }
    findUniqueClassByName(langFam, leaf, excludeTests = false) {
        const map = excludeTests ? this.prodClassesByLangAndName : this.globalClassesByLangAndName;
        const g = map.get(`${langFam}:${leaf}`);
        return g && g !== "AMBIGUOUS" ? g : null;
    }
}
/**
 * Resolve `imports`, `extends`, and `calls` edges for `targetFiles` against the
 * workspace symbol lookup (either in-memory for full index or lazy SQLite for incremental sync).
 */
export function resolveEdgesForFiles(projectRoot, targetFiles, allFilePaths, lookupInput, unresolvedOut) {
    const lookup = lookupInput instanceof Map ? new InMemorySymbolLookup(lookupInput) : lookupInput;
    const allPathsArr = [...allFilePaths];
    const allPathsSet = new Set(allPathsArr);
    const resolver = new ImportResolver(projectRoot, allPathsArr);
    const edges = [];
    const seenEdgeIds = new Set();
    const callEdgesById = new Map();
    // Group `.go` files by directory so receiver calls on a Go struct defined across
    // multiple files in the same package resolve with `resolved` confidence.
    const goFilesByDir = new Map();
    for (const p of allPathsArr) {
        if (!p.endsWith(".go"))
            continue;
        const slash = p.lastIndexOf("/");
        const dir = slash === -1 ? "." : p.slice(0, slash);
        const list = goFilesByDir.get(dir) ?? [];
        list.push(p);
        goFilesByDir.set(dir, list);
    }
    const pushEdge = (e) => {
        if (seenEdgeIds.has(e.id))
            return;
        seenEdgeIds.add(e.id);
        edges.push(e);
    };
    const pushCallEdge = (e, site) => {
        const existing = callEdgesById.get(e.id);
        if (!existing) {
            const edge = {
                ...e,
                data: { line: site.line, callsites: [site] },
            };
            callEdgesById.set(e.id, edge);
            seenEdgeIds.add(e.id);
            edges.push(edge);
            return;
        }
        if (e.confidence === "resolved" && existing.confidence !== "resolved") {
            existing.confidence = "resolved";
        }
        const existingSites = existing.data?.callsites ?? [];
        if (!existingSites.some((s) => s.line === site.line && s.condition === site.condition)) {
            existingSites.push(site);
            existingSites.sort((a, b) => a.line - b.line);
            existing.data = { line: existingSites[0].line, callsites: existingSites };
        }
    };
    // Pass 1: Resolve imports & extends first so extends map is available for self/this calls
    const importedFilesByPath = new Map();
    // localAlias -> { targetPath, importedName }
    const importBindingsByPath = new Map();
    // Local identifiers bound to external / stdlib (unresolved) imports, so Strategy 4 never guesses repo symbols for them
    const externalBindingsByPath = new Map();
    const extendsMap = new Map();
    for (const unit of targetFiles) {
        const impFiles = new Set();
        const bindings = new Map();
        const extBindings = new Set();
        importedFilesByPath.set(unit.path, impFiles);
        importBindingsByPath.set(unit.path, bindings);
        externalBindingsByPath.set(unit.path, extBindings);
        for (const imp of unit.facts.imports) {
            const resolvedPath = resolver.resolve(imp, unit.path, unit.facts.language);
            if (!resolvedPath) {
                for (const b of imp.bindings) {
                    if (b.local && b.local !== "*")
                        extBindings.add(b.local);
                }
                if (imp.bindings.length === 0 && !imp.isRelative) {
                    const tail = imp.specifier.split(/[/.:]+/).filter(Boolean).pop();
                    if (tail && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tail))
                        extBindings.add(tail);
                }
                if (unresolvedOut) {
                    unresolvedOut.push({
                        fromPath: unit.path,
                        specifier: imp.specifier,
                        isRelative: imp.isRelative,
                        language: unit.facts.language,
                    });
                }
                continue;
            }
            if (resolvedPath === unit.path)
                continue;
            impFiles.add(resolvedPath);
            pushEdge({
                id: `imports:file:${unit.path}->file:${resolvedPath}`,
                type: "imports",
                fromId: `file:${unit.path}`,
                toId: `file:${resolvedPath}`,
                fromPath: unit.path,
                toPath: resolvedPath,
                confidence: "resolved",
                data: { specifier: imp.specifier },
            });
            const pyPkgDir = unit.facts.language === "python" && resolvedPath.endsWith("/__init__.py")
                ? resolvedPath.slice(0, -"/__init__.py".length)
                : unit.facts.language === "python" && resolvedPath === "__init__.py"
                    ? ""
                    : null;
            for (const b of imp.bindings) {
                if (!b.local || b.local === "*")
                    continue;
                // Python `from ._internal import _fields` imports sibling submodule `_internal/_fields.py`
                if (pyPkgDir !== null && b.imported && b.imported !== "*") {
                    const base = pyPkgDir ? `${pyPkgDir}/${b.imported}` : b.imported;
                    const submodPath = allPathsSet.has(`${base}.py`)
                        ? `${base}.py`
                        : allPathsSet.has(`${base}/__init__.py`)
                            ? `${base}/__init__.py`
                            : null;
                    if (submodPath && submodPath !== unit.path) {
                        impFiles.add(submodPath);
                        bindings.set(b.local, { targetPath: submodPath, imported: "*" });
                        pushEdge({
                            id: `imports:file:${unit.path}->file:${submodPath}`,
                            type: "imports",
                            fromId: `file:${unit.path}`,
                            toId: `file:${submodPath}`,
                            fromPath: unit.path,
                            toPath: submodPath,
                            confidence: "resolved",
                            data: { specifier: `${imp.specifier}.${b.imported}` },
                        });
                        continue;
                    }
                }
                bindings.set(b.local, { targetPath: resolvedPath, imported: b.imported });
            }
        }
        // Resolve `extends` / `implements`
        const fileSyms = lookup.getByPath(unit.path);
        const localByName = new Map(fileSyms.map((s) => [s.name, s]));
        for (const ex of unit.facts.extendsList) {
            const childSym = localByName.get(ex.childQualifiedName);
            if (!childSym)
                continue;
            let target;
            let confidence = "resolved";
            // 1. Same file
            const sameFile = localByName.get(ex.baseName);
            if (sameFile && sameFile.id !== childSym.id) {
                target = sameFile;
            }
            // 2. Explicit import binding
            if (!target) {
                const bound = bindings.get(ex.baseName);
                if (bound) {
                    const targetSyms = lookup.getByPath(bound.targetPath);
                    target = targetSyms.find((s) => s.name === bound.imported || s.leafName === bound.imported);
                }
            }
            // 3. Any imported file declaring that class/interface
            if (!target) {
                for (const impPath of impFiles) {
                    const targetSyms = lookup.getByPath(impPath);
                    const hit = targetSyms.find((s) => (s.kind === "class" || s.kind === "interface" || s.kind === "struct") && s.leafName === ex.baseName);
                    if (hit) {
                        target = hit;
                        break;
                    }
                }
            }
            // 4. Unique global class/interface within same language family (ignoring test mocks for prod files)
            if (!target) {
                const fam = languageFamilyForPath(unit.path);
                const g = lookup.findUniqueClassByName(fam, ex.baseName, !isTestPath(unit.path));
                if (g && g.id !== childSym.id) {
                    target = g;
                    confidence = "inferred";
                }
            }
            if (target && target.id !== childSym.id) {
                pushEdge({
                    id: `extends:${childSym.id}->${target.id}`,
                    type: "extends",
                    fromId: childSym.id,
                    toId: target.id,
                    fromPath: unit.path,
                    toPath: target.path,
                    confidence,
                    data: { kind: ex.kind },
                });
                const list = extendsMap.get(childSym.id) ?? [];
                list.push({ baseId: target.id, basePath: target.path, baseName: target.name });
                extendsMap.set(childSym.id, list);
            }
        }
    }
    // Pass 2: Import-aware, type-aware, and receiver-aware call resolution
    for (const unit of targetFiles) {
        const unitFam = languageFamilyForPath(unit.path);
        const excludeTests = !isTestPath(unit.path);
        const fileSyms = lookup.getByPath(unit.path);
        const localByName = new Map(fileSyms.map((s) => [s.name, s]));
        const localByLeaf = new Map();
        for (const s of fileSyms) {
            if (!localByLeaf.has(s.leafName))
                localByLeaf.set(s.leafName, s);
        }
        const impFiles = importedFilesByPath.get(unit.path) ?? new Set();
        const bindings = importBindingsByPath.get(unit.path) ?? new Map();
        const externalBindings = externalBindingsByPath.get(unit.path) ?? new Set();
        const goDir = unitFam === "go" ? (unit.path.lastIndexOf("/") === -1 ? "." : unit.path.slice(0, unit.path.lastIndexOf("/"))) : null;
        const goSiblings = goDir ? (goFilesByDir.get(goDir) ?? []).filter((p) => p !== unit.path && (!excludeTests || !isTestPath(p))) : [];
        const findMethodOnType = (typeName, methodName) => {
            // 1. Same file
            const localMethod = localByName.get(`${typeName}.${methodName}`);
            if (localMethod)
                return { hit: localMethod, conf: "resolved" };
            // 2. Same-package Go sibling files
            if (goSiblings.length > 0) {
                for (const sib of goSiblings) {
                    const sibHit = lookup.getByPath(sib).find((s) => s.name === `${typeName}.${methodName}`);
                    if (sibHit)
                        return { hit: sibHit, conf: "resolved" };
                }
            }
            // 3. Explicit import binding for the type name
            const bound = bindings.get(typeName);
            if (bound) {
                const targetSyms = lookup.getByPath(bound.targetPath);
                const h = targetSyms.find((s) => s.name === `${bound.imported}.${methodName}`) ??
                    targetSyms.find((s) => s.name === `${typeName}.${methodName}`);
                if (h)
                    return { hit: h, conf: "resolved" };
            }
            // 4. Any imported file defining `${typeName}.${methodName}`
            for (const impPath of impFiles) {
                const h = lookup.getByPath(impPath).find((s) => s.name === `${typeName}.${methodName}`);
                if (h)
                    return { hit: h, conf: "resolved" };
            }
            // 5. Unique class/struct in same language family (excluding test mocks for prod callers)
            const cls = lookup.findUniqueClassByName(unitFam, typeName, excludeTests);
            if (cls) {
                const h = lookup.getByPath(cls.path).find((s) => s.name === `${cls.name}.${methodName}`);
                if (h)
                    return { hit: h, conf: "inferred" };
                // Also check sibling Go files in the struct's package directory
                if (unitFam === "go") {
                    const cDir = cls.path.lastIndexOf("/") === -1 ? "." : cls.path.slice(0, cls.path.lastIndexOf("/"));
                    for (const sib of goFilesByDir.get(cDir) ?? []) {
                        if (sib === cls.path || (excludeTests && isTestPath(sib)))
                            continue;
                        const sh = lookup.getByPath(sib).find((s) => s.name === `${cls.name}.${methodName}`);
                        if (sh)
                            return { hit: sh, conf: "inferred" };
                    }
                }
            }
            return undefined;
        };
        for (const call of unit.facts.calls) {
            const callerSym = call.callerQualifiedName ? localByName.get(call.callerQualifiedName) : undefined;
            const fromId = callerSym ? callerSym.id : `file:${unit.path}`;
            let target;
            let confidence = "resolved";
            // Strategy 1: self/this/cls (and Go method receiver) -> enclosing class/struct + same-package Go + 1-hop extends chain
            if ((call.receiver === "self" || call.receiver === "this" || call.receiver === "cls") && callerSym) {
                const classParts = callerSym.name.split(".");
                if (classParts.length >= 2) {
                    const enclosingClass = classParts.slice(0, -1).join(".");
                    const ownMethod = localByName.get(`${enclosingClass}.${call.callee}`);
                    if (ownMethod) {
                        target = ownMethod;
                    }
                    else {
                        if (goSiblings.length > 0) {
                            for (const sib of goSiblings) {
                                const sibHit = lookup.getByPath(sib).find((s) => s.name === `${enclosingClass}.${call.callee}`);
                                if (sibHit) {
                                    target = sibHit;
                                    break;
                                }
                            }
                        }
                        if (!target) {
                            const clsSym = localByName.get(enclosingClass);
                            const bases = clsSym ? extendsMap.get(clsSym.id) ?? [] : [];
                            for (const b of bases) {
                                const baseFileSyms = lookup.getByPath(b.basePath);
                                const inherited = baseFileSyms.find((s) => s.name === `${b.baseName}.${call.callee}`);
                                if (inherited) {
                                    target = inherited;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            // Strategy 1.5: Locally inferred receiver type (`c: Context` -> `c.json()`, `builder = GlobBuilder::new()` -> `builder.build()`)
            if (!target && call.receiverType) {
                const typedHit = findMethodOnType(call.receiverType, call.callee);
                if (typedHit) {
                    target = typedHit.hit;
                    confidence = typedHit.conf;
                }
            }
            // Strategy 2: Named receiver is an imported module/class alias (e.g. `mod.fn()` or `Class.method()`)
            if (!target && call.receiver && call.receiver !== "self" && call.receiver !== "this" && call.receiver !== "cls") {
                const bound = bindings.get(call.receiver);
                if (bound) {
                    const targetSyms = lookup.getByPath(bound.targetPath);
                    target =
                        targetSyms.find((s) => s.name === `${bound.imported}.${call.callee}`) ??
                            targetSyms.find((s) => s.name === call.callee || s.leafName === call.callee);
                }
                if (!target) {
                    const localClsMethod = localByName.get(`${call.receiver}.${call.callee}`);
                    if (localClsMethod)
                        target = localClsMethod;
                }
            }
            // Strategy 3: Bare call -> same file, same-package Go siblings, explicit import binding, then imported files
            // (skipped when callee is a locally bound parameter or variable shadowing module/global scope)
            if (!target && !call.receiver && !call.calleeIsLocal) {
                const localHit = localByName.get(call.callee) ?? localByLeaf.get(call.callee);
                if (localHit) {
                    target = localHit;
                }
                else {
                    if (goSiblings.length > 0) {
                        for (const sib of goSiblings) {
                            const sh = lookup.getByPath(sib).find((s) => s.name === call.callee);
                            if (sh) {
                                target = sh;
                                break;
                            }
                        }
                    }
                    if (!target) {
                        const bound = bindings.get(call.callee);
                        if (bound) {
                            const targetSyms = lookup.getByPath(bound.targetPath);
                            target = targetSyms.find((s) => s.name === bound.imported || s.leafName === bound.imported);
                        }
                    }
                    if (!target) {
                        for (const impPath of impFiles) {
                            const targetSyms = lookup.getByPath(impPath);
                            const hit = targetSyms.find((s) => s.name === call.callee);
                            if (hit) {
                                target = hit;
                                break;
                            }
                        }
                    }
                }
            }
            // Strategy 4: Same-language-family unique match (explicitly marked `inferred`; prod files never infer into tests)
            // Suppressed for local callable parameters/variables, external/stdlib imported modules & symbols (e.g. `json.load`),
            // and known internal module namespaces (`mod.fn` when `mod` does not define `fn`).
            const receiverIsExternal = Boolean(call.receiver) &&
                externalBindings.has(call.receiver) &&
                !bindings.has(call.receiver) &&
                !localByName.has(call.receiver);
            const receiverIsKnownNamespace = Boolean(call.receiver) && bindings.get(call.receiver)?.imported === "*";
            const receiverTypeIsExternal = Boolean(call.receiverType) && externalBindings.has(call.receiverType);
            const bareCalleeIsExternal = !call.receiver && externalBindings.has(call.callee);
            if (!target &&
                !call.calleeIsLocal &&
                !receiverIsExternal &&
                !receiverIsKnownNamespace &&
                !receiverTypeIsExternal &&
                !bareCalleeIsExternal &&
                !BUILTIN_NOISE.has(call.callee)) {
                const g = call.receiver
                    ? lookup.findUniqueMethodByLeaf(unitFam, call.callee, excludeTests)
                    : lookup.findUniqueByName(unitFam, call.callee, excludeTests);
                if (g) {
                    target = g;
                    confidence = "inferred";
                }
            }
            if (target && target.id !== fromId) {
                pushCallEdge({
                    id: `calls:${fromId}->${target.id}`,
                    type: "calls",
                    fromId,
                    toId: target.id,
                    fromPath: unit.path,
                    toPath: target.path,
                    confidence,
                    data: null,
                }, {
                    line: call.lineNumber,
                    ...(call.condition ? { condition: call.condition } : {}),
                });
            }
        }
    }
    return edges;
}
//# sourceMappingURL=call-binder.js.map