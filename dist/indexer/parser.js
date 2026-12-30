/**
 * Multi-language Tree-sitter AST parser producing immutable CAS facts (`CasFileFacts`).
 *
 * Extracts:
 * - Symbols (classes, structs, interfaces, enums, functions, methods, types, consts)
 *   with exact line spans, signatures, 1-line docstrings, export flags, and per-symbol `bodyHash`
 * - Structured import bindings (`{ imported, local }` + module specifier)
 * - Inheritance / trait / interface clauses (`extends` / `implements`)
 * - Receiver-aware call sites (`receiver`, `callee`, enclosing callable)
 * - Deterministic lossless AST outline text
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import Parser from "tree-sitter";
import { getLanguageConfig } from "./languages.js";
import { buildOutlineText } from "./outline-builder.js";
const require = createRequire(import.meta.url);
const grammarCache = new Map();
let sharedParser = null;
function getParser() {
    if (!sharedParser)
        sharedParser = new Parser();
    return sharedParser;
}
function loadGrammar(pkg, langName) {
    const cached = grammarCache.get(langName);
    if (cached)
        return cached;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(pkg);
    let grammar;
    if (langName === "typescript")
        grammar = mod.typescript;
    else if (langName === "tsx")
        grammar = mod.tsx;
    else
        grammar = mod;
    grammarCache.set(langName, grammar);
    return grammar;
}
function sha256(content) {
    return createHash("sha256").update(content).digest("hex");
}
const PRIMITIVE_TYPES = new Set([
    "string", "number", "boolean", "any", "unknown", "void", "never", "null", "undefined", "object",
    "symbol", "bigint", "Array", "Record", "Map", "Set", "Promise", "Partial", "Required", "Readonly",
    "Pick", "Omit", "ReturnType", "Parameters", "Function", "Error", "RegExp", "Date", "URL",
    "str", "int", "float", "bool", "bytes", "bytearray", "list", "dict", "set", "tuple", "frozenset",
    "Any", "None", "Optional", "Union", "Callable", "Iterable", "Iterator", "Sequence", "Mapping",
    "Type", "type", "Self", "Literal", "Final", "ClassVar", "Annotated",
    "error", "byte", "rune", "uint", "uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64",
    "float32", "float64", "uintptr", "interface", "chan", "map", "func", "struct",
    "usize", "isize", "u8", "u16", "u32", "u64", "u128", "i8", "i16", "i32", "i64", "i128", "f32", "f64", "char",
    "String", "Vec", "Option", "Result", "Box", "Rc", "Arc", "RefCell", "Cell", "Mutex", "HashMap", "HashSet",
    "BTreeMap", "BTreeSet", "Cow", "Path", "PathBuf", "OsStr", "OsString",
]);
/**
 * Extract a bare user-defined type name from a TS/Python/Go/Rust type annotation
 * (e.g. `*Context`, `&mut GlobBuilder`, `FieldInfo | None`, `Optional[ConfigWrapper]`, `mod.Router<T>`).
 */
function extractBareTypeName(raw) {
    if (!raw)
        return null;
    let t = raw.trim();
    if (!t)
        return null;
    // Unwrap Optional[X] / type[X] / Box<X> / Arc<X> / Option<X>
    const wrapper = t.match(/^(?:Optional|Option|Box|Arc|Rc|RefCell|Mutex|Readonly)\s*[<[]([^<>\[\]]+)[>\]]$/);
    if (wrapper)
        t = wrapper[1].trim();
    // Split unions (e.g. `FieldInfo | None`, `Context | undefined`) and pick first non-nullish branch
    if (t.includes("|")) {
        const branch = t
            .split("|")
            .map((b) => b.trim())
            .find((b) => b && b !== "None" && b !== "null" && b !== "undefined");
        if (!branch)
            return null;
        t = branch;
    }
    // Strip leading pointers/refs/lifetimes/slices (`*`, `&mut `, `&'a `, `[]`, `readonly `)
    t = t
        .replace(/^readonly\s+/, "")
        .replace(/^&(?:'[a-zA-Z_]\w*\s+)?(?:mut\s+)?/, "")
        .replace(/^\*+/, "")
        .replace(/^\[\]/, "")
        .trim();
    // Strip generic args `<...>` or `[...]`
    t = t.replace(/[<\[].*$/, "").trim();
    // Take trailing identifier after `.` or `::`
    if (t.includes("::"))
        t = t.split("::").pop().trim();
    if (t.includes("."))
        t = t.split(".").pop().trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t))
        return null;
    if (PRIMITIVE_TYPES.has(t))
        return null;
    return t;
}
function isPascalTypeName(name) {
    return /^[A-Z][A-Za-z0-9_]*$/.test(name) && !/^[A-Z0-9_]+$/.test(name) && !PRIMITIVE_TYPES.has(name);
}
class TypeScopeStack {
    frames = [
        { types: new Map(), locals: new Set() },
    ];
    push() {
        this.frames.push({ types: new Map(), locals: new Set() });
    }
    pop() {
        if (this.frames.length > 1)
            this.frames.pop();
    }
    declareLocal(varName) {
        if (!varName || varName === "_" || varName === "self" || varName === "this" || varName === "cls")
            return;
        if (this.frames.length <= 1)
            return;
        this.frames[this.frames.length - 1].locals.add(varName);
    }
    hasLocal(varName) {
        if (!varName)
            return false;
        for (let i = this.frames.length - 1; i >= 1; i--) {
            if (this.frames[i].locals.has(varName))
                return true;
        }
        return false;
    }
    bind(varName, rawType) {
        if (!varName || varName === "_" || varName === "self" || varName === "this" || varName === "cls")
            return;
        const bare = extractBareTypeName(rawType);
        // Explicitly record `null` when reassigned to an unknown/primitive type so any
        // previous annotation in this or an enclosing frame is invalidated immediately.
        this.frames[this.frames.length - 1].types.set(varName, bare ?? null);
    }
    lookup(varName) {
        if (!varName)
            return null;
        for (let i = this.frames.length - 1; i >= 0; i--) {
            if (this.frames[i].types.has(varName)) {
                return this.frames[i].types.get(varName) ?? null;
            }
        }
        return null;
    }
}
const CALLABLE_BOUNDARY_TYPES = new Set([
    "function_definition",
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "method_declaration",
    "arrow_function",
    "function_expression",
    "function_item",
    "class_definition",
    "class_declaration",
    "abstract_class_declaration",
    "program",
    "module",
    "source_file",
]);
function compactCond(raw, maxLen = 64) {
    const clean = raw.replace(/\s+/g, " ").trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}
/**
 * Walk upward from a call AST node to the enclosing function boundary and capture
 * up to 2 immediate control-flow guards (e.g. `if rep.passed and not setuponly`,
 * `except Exception`, `finally`, `for item in items`).
 */
function extractEnclosingCondition(callNode) {
    const guards = [];
    let child = callNode;
    let cur = callNode.parent;
    while (cur && !CALLABLE_BOUNDARY_TYPES.has(cur.type) && guards.length < 2) {
        const t = cur.type;
        if (t === "elif_clause") {
            const cond = cur.childForFieldName("condition");
            if (cond)
                guards.push(compactCond(`elif ${cond.text}`));
        }
        else if (t === "else_clause") {
            guards.push("else");
        }
        else if (t === "if_statement" || t === "if_expression") {
            const alt = cur.childForFieldName("alternative");
            if (alt && child === alt) {
                if (alt.type !== "else_clause" && alt.type !== "elif_clause" && alt.type !== "if_statement" && alt.type !== "if_expression") {
                    guards.push("else");
                }
            }
            else {
                const cond = cur.childForFieldName("condition");
                if (cond && child !== cond) {
                    const condText = cond.text.replace(/^\((.*)\)$/, "$1").trim();
                    guards.push(compactCond(`if ${condText}`));
                }
            }
        }
        else if (t === "except_clause" || t === "catch_clause") {
            const header = cur.text.split(/[:{]/)[0] ?? t;
            guards.push(compactCond(header));
        }
        else if (t === "finally_clause") {
            guards.push("finally");
        }
        else if (t === "for_statement" || t === "for_in_statement" || t === "for_expression") {
            const header = cur.text.split(/[:{]/)[0] ?? "for";
            guards.push(compactCond(header, 48));
        }
        else if (t === "while_statement" || t === "while_expression") {
            const cond = cur.childForFieldName("condition");
            if (cond && child !== cond) {
                guards.push(compactCond(`while ${cond.text.replace(/^\((.*)\)$/, "$1").trim()}`, 48));
            }
        }
        else if (t === "match_arm" || t === "case_clause" || t === "switch_case") {
            const header = cur.text.split(/[:=>{]/)[0] ?? "case";
            guards.push(compactCond(header, 48));
        }
        child = cur;
        cur = cur.parent;
    }
    if (guards.length === 0)
        return undefined;
    return guards.reverse().join(" > ");
}
function extractSignature(node, lines) {
    const start = node.startPosition.row;
    const end = Math.min(node.endPosition.row, start + 3);
    const parts = [];
    let parenDepth = 0;
    for (let r = start; r <= end; r++) {
        const raw = (lines[r] ?? "").trim();
        if (!raw)
            continue;
        let cut = -1;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === "(")
                parenDepth++;
            else if (ch === ")")
                parenDepth = Math.max(0, parenDepth - 1);
            else if (ch === "{" && parenDepth === 0) {
                cut = i;
                break;
            }
        }
        if (cut !== -1) {
            const prefix = raw.slice(0, cut).trim();
            if (prefix)
                parts.push(prefix);
            break;
        }
        if (raw.endsWith(":") && parenDepth === 0) {
            parts.push(raw.slice(0, -1).trim());
            break;
        }
        parts.push(raw);
        if (raw.includes("=>") && parenDepth === 0) {
            const idx = parts[parts.length - 1].indexOf("=>");
            parts[parts.length - 1] = parts[parts.length - 1].slice(0, idx + 2).trim();
            break;
        }
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 220);
}
function isBannerComment(text) {
    return /[─═]{3,}|^[-*=]{4,}|[-*=]{4,}$/.test(text);
}
function extractLeadingDoc(node, lines) {
    // Check immediately preceding comment line(s) for JSDoc / `///` / `//` docstrings
    const row = node.startPosition.row;
    for (let r = row - 1; r >= Math.max(0, row - 6); r--) {
        const line = (lines[r] ?? "").trim();
        if (!line)
            continue;
        if (line.startsWith("///")) {
            const doc = line.replace(/^\/\/\/\s*/, "").trim();
            if (!isBannerComment(doc))
                return doc.slice(0, 160);
            return "";
        }
        if (line.startsWith("//")) {
            const doc = line.replace(/^\/\/\s*/, "").trim();
            if (!isBannerComment(doc))
                return doc.slice(0, 160);
            return "";
        }
        if (line.endsWith("*/")) {
            // Walk up to find first meaningful JSDoc sentence
            for (let j = r; j >= Math.max(0, r - 12); j--) {
                const l = (lines[j] ?? "").trim();
                if (l.startsWith("/**")) {
                    const inline = l.replace(/^\/\*\*\s*/, "").replace(/\*\/$/, "").trim();
                    if (inline && !isBannerComment(inline))
                        return inline.slice(0, 160);
                    for (let k = j + 1; k <= r; k++) {
                        const inner = (lines[k] ?? "").trim().replace(/^\*\s?/, "").replace(/\*\/$/, "").trim();
                        if (inner && !inner.startsWith("@") && !isBannerComment(inner))
                            return inner.slice(0, 160);
                    }
                    break;
                }
            }
            break;
        }
        // Skip decorators/attributes like `@export` or `#[derive(...)]`
        if (line.startsWith("@") || line.startsWith("#["))
            continue;
        break;
    }
    return "";
}
function extractPythonDocstring(bodyNode) {
    if (!bodyNode)
        return "";
    for (let i = 0; i < bodyNode.namedChildCount; i++) {
        const stmt = bodyNode.namedChild(i);
        if (!stmt)
            continue;
        if (stmt.type === "expression_statement") {
            const expr = stmt.firstNamedChild;
            if (expr && expr.type === "string") {
                const raw = expr.text.replace(/^[rRuUfFbB]{0,2}("""|'''|"|')/, "").replace(/("""|'''|"|')$/, "");
                const firstLine = raw
                    .split("\n")
                    .map((l) => l.trim())
                    .find((l) => l.length > 0);
                return (firstLine ?? "").slice(0, 160);
            }
        }
        break;
    }
    return "";
}
function makeBodyHash(lines, lineStart, lineEnd) {
    return sha256(lines.slice(lineStart - 1, lineEnd).join("\n"));
}
function cleanIdent(text) {
    return text.replace(/<[^>]*>/g, "").replace(/\([^)]*\)/g, "").trim();
}
// ─── TypeScript / TSX / JavaScript Walker ───────────────────────────
function walkTS(root, lines, symbols, imports, extendsList, calls) {
    const scopeStack = [];
    const callableStack = [];
    const typeEnv = new TypeScopeStack();
    const bindTsParams = (fnNode) => {
        const params = fnNode.childForFieldName("parameters");
        if (!params) {
            // Single-arg JS arrow function `cb => cb()`
            const single = fnNode.childForFieldName("parameter");
            if (single?.type === "identifier")
                typeEnv.declareLocal(single.text);
            return;
        }
        for (let i = 0; i < params.namedChildCount; i++) {
            const p = params.namedChild(i);
            if (!p)
                continue;
            if (p.type === "required_parameter" || p.type === "optional_parameter") {
                const pat = p.childForFieldName("pattern");
                const typeAnn = p.childForFieldName("type");
                if (pat?.type === "identifier") {
                    typeEnv.declareLocal(pat.text);
                    if (typeAnn)
                        typeEnv.bind(pat.text, typeAnn.text.replace(/^:\s*/, ""));
                }
            }
            else if (p.type === "identifier") {
                typeEnv.declareLocal(p.text);
            }
            else if (p.type === "rest_pattern") {
                const id = p.namedChildren.find((c) => c.type === "identifier");
                if (id)
                    typeEnv.declareLocal(id.text);
            }
        }
    };
    const inferTsExprType = (expr) => {
        if (!expr)
            return null;
        if (expr.type === "new_expression") {
            const ctor = expr.childForFieldName("constructor");
            if (ctor?.type === "identifier")
                return ctor.text;
            if (ctor?.type === "member_expression")
                return ctor.childForFieldName("property")?.text ?? null;
        }
        if (expr.type === "as_expression") {
            return expr.namedChild(1)?.text ?? null;
        }
        if (expr.type === "call_expression") {
            const fn = expr.childForFieldName("function");
            if (fn?.type === "member_expression") {
                const obj = fn.childForFieldName("object");
                if (obj?.type === "identifier" && isPascalTypeName(obj.text))
                    return obj.text;
            }
        }
        return null;
    };
    const pushSym = (node, leafName, kind, exported, docNode = node) => {
        const qualifiedName = scopeStack.length > 0 ? `${scopeStack.join(".")}.${leafName}` : leafName;
        const lineStart = node.startPosition.row + 1;
        const lineEnd = node.endPosition.row + 1;
        symbols.push({
            qualifiedName,
            leafName,
            kind,
            lineStart,
            lineEnd,
            signature: extractSignature(node, lines),
            doc: extractLeadingDoc(docNode, lines),
            bodyHash: makeBodyHash(lines, lineStart, lineEnd),
            scopePath: [...scopeStack],
            exported,
        });
        return qualifiedName;
    };
    const extractHeritage = (node, childQualified) => {
        for (let i = 0; i < node.namedChildCount; i++) {
            const child = node.namedChild(i);
            if (!child)
                continue;
            if (child.type === "class_heritage" || child.type === "extends_type_clause" || child.type === "extends_clause") {
                for (let j = 0; j < child.namedChildCount; j++) {
                    const clause = child.namedChild(j);
                    if (!clause)
                        continue;
                    const kind = clause.type === "implements_clause" ? "implements" : "extends";
                    if (clause.type === "extends_clause" || clause.type === "implements_clause") {
                        for (let k = 0; k < clause.namedChildCount; k++) {
                            const ref = clause.namedChild(k);
                            if (!ref)
                                continue;
                            const baseName = cleanIdent(ref.text);
                            if (baseName) {
                                extendsList.push({
                                    childQualifiedName: childQualified,
                                    baseName,
                                    kind,
                                    lineNumber: ref.startPosition.row + 1,
                                });
                            }
                        }
                    }
                    else {
                        const baseName = cleanIdent(clause.text);
                        if (baseName) {
                            extendsList.push({
                                childQualifiedName: childQualified,
                                baseName,
                                kind: "extends",
                                lineNumber: clause.startPosition.row + 1,
                            });
                        }
                    }
                }
            }
        }
    };
    const extractTsImport = (node) => {
        const src = node.childForFieldName("source");
        if (!src)
            return;
        const specifier = src.text.replace(/^["']|["']$/g, "");
        if (!specifier)
            return;
        const bindings = [];
        const walkClause = (n) => {
            if (n.type === "import_specifier" || n.type === "export_specifier") {
                const nameNode = n.childForFieldName("name");
                const aliasNode = n.childForFieldName("alias");
                if (nameNode) {
                    bindings.push({
                        imported: nameNode.text,
                        local: aliasNode ? aliasNode.text : nameNode.text,
                    });
                }
                return;
            }
            if (n.type === "namespace_import") {
                const id = n.namedChildren.find((c) => c.type === "identifier");
                if (id)
                    bindings.push({ imported: "*", local: id.text });
                return;
            }
            if (n.type === "import_clause") {
                const defIdent = n.namedChildren.find((c) => c.type === "identifier");
                if (defIdent)
                    bindings.push({ imported: "default", local: defIdent.text });
            }
            for (let i = 0; i < n.namedChildCount; i++) {
                const c = n.namedChild(i);
                if (c && c !== src)
                    walkClause(c);
            }
        };
        walkClause(node);
        imports.push({
            specifier,
            bindings,
            isRelative: specifier.startsWith("."),
            lineNumber: node.startPosition.row + 1,
        });
    };
    const visit = (node, exportedCtx = false, docTarget) => {
        switch (node.type) {
            case "import_statement":
                extractTsImport(node);
                return;
            case "export_statement": {
                if (node.childForFieldName("source")) {
                    extractTsImport(node);
                }
                for (let i = 0; i < node.namedChildCount; i++) {
                    const c = node.namedChild(i);
                    if (c)
                        visit(c, true, node);
                }
                return;
            }
            case "class_declaration":
            case "abstract_class_declaration": {
                const nameNode = node.childForFieldName("name");
                const leaf = nameNode?.text;
                if (leaf) {
                    const qn = pushSym(node, leaf, "class", exportedCtx, docTarget ?? node);
                    extractHeritage(node, qn);
                    scopeStack.push(leaf);
                    const body = node.childForFieldName("body");
                    if (body) {
                        for (let i = 0; i < body.namedChildCount; i++) {
                            const c = body.namedChild(i);
                            if (c)
                                visit(c, false);
                        }
                    }
                    scopeStack.pop();
                    return;
                }
                break;
            }
            case "interface_declaration": {
                const nameNode = node.childForFieldName("name");
                if (nameNode) {
                    const qn = pushSym(node, nameNode.text, "interface", exportedCtx, docTarget ?? node);
                    extractHeritage(node, qn);
                }
                return;
            }
            case "type_alias_declaration": {
                const nameNode = node.childForFieldName("name");
                if (nameNode)
                    pushSym(node, nameNode.text, "type", exportedCtx, docTarget ?? node);
                return;
            }
            case "enum_declaration": {
                const nameNode = node.childForFieldName("name");
                if (nameNode)
                    pushSym(node, nameNode.text, "enum", exportedCtx, docTarget ?? node);
                return;
            }
            case "function_declaration":
            case "generator_function_declaration": {
                const nameNode = node.childForFieldName("name");
                if (nameNode) {
                    const qn = pushSym(node, nameNode.text, "function", exportedCtx, docTarget ?? node);
                    callableStack.push(qn);
                    typeEnv.push();
                    bindTsParams(node);
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body, false);
                    typeEnv.pop();
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "method_definition": {
                const nameNode = node.childForFieldName("name");
                if (nameNode) {
                    const qn = pushSym(node, nameNode.text, "method", exportedCtx, node);
                    callableStack.push(qn);
                    typeEnv.push();
                    bindTsParams(node);
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body, false);
                    typeEnv.pop();
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "arrow_function":
            case "function_expression": {
                typeEnv.push();
                bindTsParams(node);
                const body = node.childForFieldName("body");
                if (body)
                    visit(body, false);
                typeEnv.pop();
                return;
            }
            case "variable_declarator": {
                const nameNode = node.childForFieldName("name");
                const typeAnn = node.childForFieldName("type");
                const val = node.childForFieldName("value");
                if (val)
                    visit(val, false);
                if (nameNode?.type === "identifier") {
                    typeEnv.declareLocal(nameNode.text);
                    if (typeAnn)
                        typeEnv.bind(nameNode.text, typeAnn.text.replace(/^:\s*/, ""));
                    else
                        typeEnv.bind(nameNode.text, inferTsExprType(val));
                }
                return;
            }
            case "assignment_expression": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (right)
                    visit(right, false);
                if (left?.type === "identifier") {
                    typeEnv.bind(left.text, inferTsExprType(right));
                }
                else if (left) {
                    visit(left, false);
                }
                return;
            }
            case "lexical_declaration":
            case "variable_declaration": {
                if (scopeStack.length === 0 && callableStack.length === 0) {
                    for (let i = 0; i < node.namedChildCount; i++) {
                        const decl = node.namedChild(i);
                        if (!decl || decl.type !== "variable_declarator")
                            continue;
                        const nameNode = decl.childForFieldName("name");
                        const typeAnn = decl.childForFieldName("type");
                        const val = decl.childForFieldName("value");
                        if (!nameNode || nameNode.type !== "identifier")
                            continue;
                        if (typeAnn)
                            typeEnv.bind(nameNode.text, typeAnn.text.replace(/^:\s*/, ""));
                        else
                            typeEnv.bind(nameNode.text, inferTsExprType(val));
                        const isFn = val?.type === "arrow_function" || val?.type === "function_expression";
                        if (isFn || exportedCtx) {
                            const qn = pushSym(decl, nameNode.text, isFn ? "function" : "const", exportedCtx, docTarget ?? node);
                            if (isFn && val) {
                                callableStack.push(qn);
                                visit(val, false);
                                callableStack.pop();
                            }
                            else if (val) {
                                visit(val, false);
                            }
                        }
                        else if (val) {
                            visit(val, false);
                        }
                    }
                    return;
                }
                break;
            }
            case "call_expression":
            case "new_expression": {
                const fn = node.childForFieldName("function") ?? node.childForFieldName("constructor");
                if (fn) {
                    const cond = extractEnclosingCondition(node);
                    if (fn.type === "identifier") {
                        const isLocal = typeEnv.hasLocal(fn.text);
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver: null,
                            ...(isLocal ? { calleeIsLocal: true } : {}),
                            ...(cond ? { condition: cond } : {}),
                            callee: fn.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                    else if (fn.type === "member_expression") {
                        const obj = fn.childForFieldName("object");
                        const prop = fn.childForFieldName("property");
                        if (prop) {
                            const rec = obj?.type === "this" ? "this" : obj?.type === "identifier" ? obj.text : null;
                            const recType = rec && rec !== "this" ? typeEnv.lookup(rec) : null;
                            calls.push({
                                callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                                receiver: rec,
                                ...(recType ? { receiverType: recType } : {}),
                                ...(cond ? { condition: cond } : {}),
                                callee: prop.text,
                                lineNumber: node.startPosition.row + 1,
                            });
                        }
                    }
                }
                break;
            }
        }
        for (let i = 0; i < node.namedChildCount; i++) {
            const c = node.namedChild(i);
            if (c)
                visit(c, false);
        }
    };
    visit(root);
}
// ─── Python Walker ──────────────────────────────────────────────────
function walkPython(root, lines, symbols, imports, extendsList, calls) {
    const scopeStack = [];
    const callableStack = [];
    const typeEnv = new TypeScopeStack();
    const bindPyParams = (fnNode) => {
        const params = fnNode.childForFieldName("parameters");
        if (!params)
            return;
        for (let i = 0; i < params.namedChildCount; i++) {
            const p = params.namedChild(i);
            if (!p)
                continue;
            if (p.type === "identifier") {
                typeEnv.declareLocal(p.text);
            }
            else if (p.type === "default_parameter") {
                const nameNode = p.childForFieldName("name");
                if (nameNode?.type === "identifier")
                    typeEnv.declareLocal(nameNode.text);
            }
            else if (p.type === "typed_parameter") {
                const nameNode = p.namedChildren.find((c) => c.type === "identifier");
                const typeNode = p.childForFieldName("type");
                if (nameNode) {
                    typeEnv.declareLocal(nameNode.text);
                    if (typeNode)
                        typeEnv.bind(nameNode.text, typeNode.text);
                }
            }
            else if (p.type === "typed_default_parameter") {
                const nameNode = p.childForFieldName("name");
                const typeNode = p.childForFieldName("type");
                if (nameNode?.type === "identifier") {
                    typeEnv.declareLocal(nameNode.text);
                    if (typeNode)
                        typeEnv.bind(nameNode.text, typeNode.text);
                }
            }
            else if (p.type === "list_splat_pattern" || p.type === "dictionary_splat_pattern") {
                const id = p.namedChildren.find((c) => c.type === "identifier");
                if (id)
                    typeEnv.declareLocal(id.text);
            }
        }
    };
    const inferPyExprType = (expr) => {
        if (!expr || expr.type !== "call")
            return null;
        const fn = expr.childForFieldName("function");
        if (!fn)
            return null;
        if (fn.type === "identifier" && isPascalTypeName(fn.text))
            return fn.text;
        if (fn.type === "attribute") {
            const obj = fn.childForFieldName("object");
            const attr = fn.childForFieldName("attribute");
            // e.g. `ConfigWrapper.for_model(...)` or `mod.FieldInfo(...)`
            if (attr && isPascalTypeName(attr.text))
                return attr.text;
            if (obj?.type === "identifier" && isPascalTypeName(obj.text))
                return obj.text;
        }
        return null;
    };
    const visit = (node, outerNode) => {
        switch (node.type) {
            case "import_statement": {
                for (let i = 0; i < node.namedChildCount; i++) {
                    const child = node.namedChild(i);
                    if (!child)
                        continue;
                    if (child.type === "dotted_name") {
                        const spec = child.text;
                        const local = spec.split(".")[0];
                        imports.push({
                            specifier: spec,
                            bindings: [{ imported: "*", local }],
                            isRelative: false,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                    else if (child.type === "aliased_import") {
                        const nameNode = child.childForFieldName("name");
                        const aliasNode = child.childForFieldName("alias");
                        if (nameNode) {
                            imports.push({
                                specifier: nameNode.text,
                                bindings: [{ imported: "*", local: aliasNode ? aliasNode.text : nameNode.text }],
                                isRelative: false,
                                lineNumber: node.startPosition.row + 1,
                            });
                        }
                    }
                }
                return;
            }
            case "import_from_statement": {
                const modNode = node.childForFieldName("module_name");
                const specifier = modNode ? modNode.text : "";
                const bindings = [];
                for (let i = 0; i < node.namedChildCount; i++) {
                    const child = node.namedChild(i);
                    if (!child || child === modNode)
                        continue;
                    if (child.type === "dotted_name") {
                        bindings.push({ imported: child.text, local: child.text });
                    }
                    else if (child.type === "aliased_import") {
                        const nameNode = child.childForFieldName("name");
                        const aliasNode = child.childForFieldName("alias");
                        if (nameNode) {
                            bindings.push({
                                imported: nameNode.text,
                                local: aliasNode ? aliasNode.text : nameNode.text,
                            });
                        }
                    }
                    else if (child.type === "wildcard_import") {
                        bindings.push({ imported: "*", local: "*" });
                    }
                }
                if (specifier) {
                    imports.push({
                        specifier,
                        bindings,
                        isRelative: specifier.startsWith("."),
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                return;
            }
            case "decorated_definition": {
                const def = node.namedChildren.find((c) => c.type === "function_definition" || c.type === "class_definition");
                if (def) {
                    visit(def, node);
                    return;
                }
                break;
            }
            case "class_definition": {
                const nameNode = node.childForFieldName("name");
                const body = node.childForFieldName("body");
                if (nameNode) {
                    const spanNode = outerNode ?? node;
                    const leaf = nameNode.text;
                    const qualifiedName = scopeStack.length > 0 ? `${scopeStack.join(".")}.${leaf}` : leaf;
                    const lineStart = spanNode.startPosition.row + 1;
                    const lineEnd = spanNode.endPosition.row + 1;
                    symbols.push({
                        qualifiedName,
                        leafName: leaf,
                        kind: "class",
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractPythonDocstring(body),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: [...scopeStack],
                        exported: !leaf.startsWith("_"),
                    });
                    // Extract base classes (`superclasses` argument_list)
                    const supers = node.childForFieldName("superclasses");
                    if (supers) {
                        for (let i = 0; i < supers.namedChildCount; i++) {
                            const arg = supers.namedChild(i);
                            if (!arg || arg.type === "keyword_argument")
                                continue;
                            const rawBase = arg.type === "subscript"
                                ? (arg.childForFieldName("value")?.text ?? arg.text)
                                : arg.text;
                            const baseName = rawBase.includes(".") ? rawBase.split(".").pop() : rawBase;
                            if (baseName && baseName !== "object" && baseName !== "Generic" && baseName !== "Protocol") {
                                extendsList.push({
                                    childQualifiedName: qualifiedName,
                                    baseName,
                                    kind: "extends",
                                    lineNumber: arg.startPosition.row + 1,
                                });
                            }
                        }
                    }
                    scopeStack.push(leaf);
                    if (body) {
                        for (let i = 0; i < body.namedChildCount; i++) {
                            const c = body.namedChild(i);
                            if (c)
                                visit(c);
                        }
                    }
                    scopeStack.pop();
                    return;
                }
                break;
            }
            case "function_definition": {
                const nameNode = node.childForFieldName("name");
                const body = node.childForFieldName("body");
                if (nameNode) {
                    const spanNode = outerNode ?? node;
                    const leaf = nameNode.text;
                    const kind = scopeStack.length > 0 ? "method" : "function";
                    const qualifiedName = scopeStack.length > 0 ? `${scopeStack.join(".")}.${leaf}` : leaf;
                    const lineStart = spanNode.startPosition.row + 1;
                    const lineEnd = spanNode.endPosition.row + 1;
                    symbols.push({
                        qualifiedName,
                        leafName: leaf,
                        kind,
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractPythonDocstring(body),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: [...scopeStack],
                        exported: scopeStack.length === 0 && !leaf.startsWith("_"),
                    });
                    callableStack.push(qualifiedName);
                    typeEnv.push();
                    bindPyParams(node);
                    if (body) {
                        for (let i = 0; i < body.namedChildCount; i++) {
                            const c = body.namedChild(i);
                            if (c)
                                visit(c);
                        }
                    }
                    typeEnv.pop();
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "assignment": {
                const left = node.childForFieldName("left");
                const typeNode = node.childForFieldName("type");
                const right = node.childForFieldName("right");
                if (right)
                    visit(right);
                if (left?.type === "identifier") {
                    typeEnv.declareLocal(left.text);
                    if (typeNode)
                        typeEnv.bind(left.text, typeNode.text);
                    else
                        typeEnv.bind(left.text, inferPyExprType(right));
                }
                else if (left) {
                    visit(left);
                }
                return;
            }
            case "call": {
                const fn = node.childForFieldName("function");
                if (fn) {
                    const cond = extractEnclosingCondition(node);
                    if (fn.type === "identifier") {
                        const isLocal = typeEnv.hasLocal(fn.text);
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver: null,
                            ...(isLocal ? { calleeIsLocal: true } : {}),
                            ...(cond ? { condition: cond } : {}),
                            callee: fn.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                    else if (fn.type === "attribute") {
                        const obj = fn.childForFieldName("object");
                        const attr = fn.childForFieldName("attribute");
                        if (attr) {
                            const rec = obj?.type === "identifier"
                                ? obj.text
                                : obj?.type === "attribute" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(obj.text)
                                    ? obj.text.slice(0, 48)
                                    : null;
                            const recType = rec && rec !== "self" && rec !== "cls" && !rec.includes(".")
                                ? (typeEnv.lookup(rec) ?? (isPascalTypeName(rec) ? rec : null))
                                : null;
                            calls.push({
                                callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                                receiver: rec,
                                ...(recType ? { receiverType: recType } : {}),
                                ...(cond ? { condition: cond } : {}),
                                callee: attr.text,
                                lineNumber: node.startPosition.row + 1,
                            });
                        }
                    }
                }
                break;
            }
        }
        for (let i = 0; i < node.namedChildCount; i++) {
            const c = node.namedChild(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
// ─── Go Walker ──────────────────────────────────────────────────────
function walkGo(root, lines, symbols, imports, extendsList, calls) {
    const callableStack = [];
    const receiverVarStack = [];
    const typeEnv = new TypeScopeStack();
    const bindGoParams = (fnNode) => {
        const params = fnNode.childForFieldName("parameters");
        if (!params)
            return;
        for (let i = 0; i < params.namedChildCount; i++) {
            const p = params.namedChild(i);
            if (!p || p.type !== "parameter_declaration")
                continue;
            const typeNode = p.childForFieldName("type");
            if (!typeNode)
                continue;
            for (let j = 0; j < p.namedChildCount; j++) {
                const ch = p.namedChild(j);
                if (ch && ch.type === "identifier" && ch !== typeNode) {
                    typeEnv.declareLocal(ch.text);
                    typeEnv.bind(ch.text, typeNode.text);
                }
            }
        }
    };
    const inferGoExprType = (expr) => {
        if (!expr)
            return null;
        if (expr.type === "unary_expression") {
            return inferGoExprType(expr.childForFieldName("operand"));
        }
        if (expr.type === "composite_literal") {
            return expr.childForFieldName("type")?.text ?? null;
        }
        if (expr.type === "call_expression") {
            const fn = expr.childForFieldName("function");
            const fnName = fn?.type === "identifier" ? fn.text : fn?.type === "selector_expression" ? fn.childForFieldName("field")?.text : null;
            if (fnName && fnName.startsWith("New") && fnName.length > 3 && isPascalTypeName(fnName.slice(3))) {
                return fnName.slice(3);
            }
        }
        return null;
    };
    const visit = (node) => {
        switch (node.type) {
            case "import_spec": {
                const pathNode = node.childForFieldName("path");
                const nameNode = node.childForFieldName("name");
                if (pathNode) {
                    const spec = pathNode.text.replace(/^["`]|["`]$/g, "");
                    const local = nameNode ? nameNode.text : spec.split("/").pop() ?? spec;
                    imports.push({
                        specifier: spec,
                        bindings: [{ imported: "*", local }],
                        isRelative: spec.startsWith("."),
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                return;
            }
            case "type_declaration": {
                for (let i = 0; i < node.namedChildCount; i++) {
                    const spec = node.namedChild(i);
                    if (!spec || spec.type !== "type_spec")
                        continue;
                    const nameNode = spec.childForFieldName("name");
                    const typeNode = spec.childForFieldName("type");
                    if (!nameNode)
                        continue;
                    const kind = typeNode?.type === "struct_type"
                        ? "struct"
                        : typeNode?.type === "interface_type"
                            ? "interface"
                            : "type";
                    const lineStart = node.startPosition.row + 1;
                    const lineEnd = node.endPosition.row + 1;
                    const name = nameNode.text;
                    symbols.push({
                        qualifiedName: name,
                        leafName: name,
                        kind,
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractLeadingDoc(node, lines),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: [],
                        exported: /^[A-Z]/.test(name),
                    });
                    // Embedded structs -> extends
                    if (typeNode?.type === "struct_type") {
                        const fieldList = typeNode.namedChildren.find((c) => c.type === "field_declaration_list");
                        if (fieldList) {
                            for (const f of fieldList.namedChildren) {
                                if (f.type === "field_declaration" && f.namedChildCount === 1) {
                                    const embedded = f.firstNamedChild?.text.replace(/^\*/, "");
                                    if (embedded) {
                                        extendsList.push({
                                            childQualifiedName: name,
                                            baseName: embedded.split(".").pop(),
                                            kind: "extends",
                                            lineNumber: f.startPosition.row + 1,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
                return;
            }
            case "function_declaration": {
                const nameNode = node.childForFieldName("name");
                if (nameNode) {
                    const name = nameNode.text;
                    const lineStart = node.startPosition.row + 1;
                    const lineEnd = node.endPosition.row + 1;
                    symbols.push({
                        qualifiedName: name,
                        leafName: name,
                        kind: "function",
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractLeadingDoc(node, lines),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: [],
                        exported: /^[A-Z]/.test(name),
                    });
                    callableStack.push(name);
                    receiverVarStack.push(null);
                    typeEnv.push();
                    bindGoParams(node);
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body);
                    typeEnv.pop();
                    receiverVarStack.pop();
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "method_declaration": {
                const nameNode = node.childForFieldName("name");
                const recvNode = node.childForFieldName("receiver");
                if (nameNode) {
                    let recvType = "";
                    let recvVar = null;
                    if (recvNode) {
                        const param = recvNode.namedChildren.find((c) => c.type === "parameter_declaration");
                        const typeNode = param?.childForFieldName("type");
                        const varNode = param?.childForFieldName("name");
                        if (typeNode)
                            recvType = typeNode.text.replace(/^\*/, "").replace(/\[.*\]/, "");
                        if (varNode && varNode.text !== "_")
                            recvVar = varNode.text;
                    }
                    const leaf = nameNode.text;
                    const qn = recvType ? `${recvType}.${leaf}` : leaf;
                    const lineStart = node.startPosition.row + 1;
                    const lineEnd = node.endPosition.row + 1;
                    symbols.push({
                        qualifiedName: qn,
                        leafName: leaf,
                        kind: "method",
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractLeadingDoc(node, lines),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: recvType ? [recvType] : [],
                        exported: /^[A-Z]/.test(leaf),
                    });
                    callableStack.push(qn);
                    receiverVarStack.push(recvVar);
                    typeEnv.push();
                    bindGoParams(node);
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body);
                    typeEnv.pop();
                    receiverVarStack.pop();
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "short_var_declaration": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (right)
                    visit(right);
                if (left) {
                    for (let i = 0; i < left.namedChildCount; i++) {
                        const id = left.namedChild(i);
                        if (id?.type === "identifier")
                            typeEnv.declareLocal(id.text);
                    }
                }
                if (left && right && left.namedChildCount === 1 && right.namedChildCount === 1) {
                    const id = left.namedChild(0);
                    const val = right.namedChild(0);
                    if (id?.type === "identifier")
                        typeEnv.bind(id.text, inferGoExprType(val));
                }
                return;
            }
            case "assignment_statement": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (right)
                    visit(right);
                if (left && right && left.namedChildCount === 1 && right.namedChildCount === 1) {
                    const id = left.namedChild(0);
                    const val = right.namedChild(0);
                    if (id?.type === "identifier")
                        typeEnv.bind(id.text, inferGoExprType(val));
                }
                else if (left) {
                    for (let i = 0; i < left.namedChildCount; i++) {
                        const id = left.namedChild(i);
                        if (id?.type === "identifier")
                            typeEnv.bind(id.text, null);
                    }
                }
                return;
            }
            case "var_spec": {
                const nameNode = node.childForFieldName("name");
                const typeNode = node.childForFieldName("type");
                const val = node.childForFieldName("value");
                if (nameNode?.type === "identifier") {
                    typeEnv.declareLocal(nameNode.text);
                    if (typeNode)
                        typeEnv.bind(nameNode.text, typeNode.text);
                    else if (val)
                        typeEnv.bind(nameNode.text, inferGoExprType(val.namedChild(0) ?? val));
                }
                break;
            }
            case "call_expression": {
                const fn = node.childForFieldName("function");
                const cond = extractEnclosingCondition(node);
                if (fn?.type === "identifier") {
                    const isLocal = typeEnv.hasLocal(fn.text);
                    calls.push({
                        callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                        receiver: null,
                        ...(isLocal ? { calleeIsLocal: true } : {}),
                        ...(cond ? { condition: cond } : {}),
                        callee: fn.text,
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                else if (fn?.type === "selector_expression") {
                    const op = fn.childForFieldName("operand");
                    const field = fn.childForFieldName("field");
                    if (field) {
                        const activeRecv = receiverVarStack[receiverVarStack.length - 1] ?? null;
                        const rawRecv = op?.type === "identifier" ? op.text : null;
                        const receiver = rawRecv && activeRecv && rawRecv === activeRecv ? "self" : rawRecv;
                        const recType = receiver && receiver !== "self" ? typeEnv.lookup(receiver) : null;
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver,
                            ...(recType ? { receiverType: recType } : {}),
                            ...(cond ? { condition: cond } : {}),
                            callee: field.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                }
                break;
            }
        }
        for (let i = 0; i < node.namedChildCount; i++) {
            const c = node.namedChild(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
// ─── Rust Walker ────────────────────────────────────────────────────
function walkRust(root, lines, symbols, imports, extendsList, calls) {
    const scopeStack = [];
    const callableStack = [];
    const typeEnv = new TypeScopeStack();
    const bindRustParams = (fnNode) => {
        const params = fnNode.childForFieldName("parameters");
        if (!params)
            return;
        for (let i = 0; i < params.namedChildCount; i++) {
            const p = params.namedChild(i);
            if (!p || p.type !== "parameter")
                continue;
            const pat = p.childForFieldName("pattern");
            const typeNode = p.childForFieldName("type");
            const varName = pat?.type === "identifier" ? pat.text : pat?.type === "mutable_specifier" ? null : pat?.namedChildren.find((c) => c.type === "identifier")?.text;
            if (varName) {
                typeEnv.declareLocal(varName);
                if (typeNode)
                    typeEnv.bind(varName, typeNode.text);
            }
        }
    };
    const inferRustExprType = (expr) => {
        if (!expr)
            return null;
        if (expr.type === "struct_expression") {
            return expr.childForFieldName("name")?.text ?? null;
        }
        if (expr.type === "call_expression") {
            const fn = expr.childForFieldName("function");
            if (fn?.type === "scoped_identifier") {
                const parts = fn.text.split("::");
                if (parts.length >= 2) {
                    const maybeType = parts[parts.length - 2];
                    if (maybeType === "Self")
                        return scopeStack[scopeStack.length - 1] ?? null;
                    if (isPascalTypeName(maybeType))
                        return maybeType;
                }
            }
        }
        return null;
    };
    const isPub = (node) => node.namedChildren.some((c) => c.type === "visibility_modifier");
    const visit = (node) => {
        switch (node.type) {
            case "use_declaration": {
                const arg = node.childForFieldName("argument");
                if (arg) {
                    const raw = arg.text.replace(/\s+/g, "");
                    const leaf = raw.split("::").pop()?.replace(/[{}]/g, "") ?? "";
                    imports.push({
                        specifier: raw.replace(/::\{.*\}$/, ""),
                        bindings: leaf ? [{ imported: leaf, local: leaf }] : [],
                        isRelative: raw.startsWith("self::") || raw.startsWith("super::") || raw.startsWith("crate::"),
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                return;
            }
            case "mod_item": {
                const nameNode = node.childForFieldName("name");
                const body = node.childForFieldName("body");
                if (nameNode && !body) {
                    imports.push({
                        specifier: `self::${nameNode.text}`,
                        bindings: [{ imported: "*", local: nameNode.text }],
                        isRelative: true,
                        lineNumber: node.startPosition.row + 1,
                    });
                    return;
                }
                break;
            }
            case "struct_item":
            case "enum_item":
            case "trait_item": {
                const nameNode = node.childForFieldName("name");
                if (nameNode) {
                    const kind = node.type === "struct_item" ? "struct" : node.type === "enum_item" ? "enum" : "interface";
                    const lineStart = node.startPosition.row + 1;
                    const lineEnd = node.endPosition.row + 1;
                    symbols.push({
                        qualifiedName: nameNode.text,
                        leafName: nameNode.text,
                        kind,
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractLeadingDoc(node, lines),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: [...scopeStack],
                        exported: isPub(node),
                    });
                    if (node.type === "trait_item") {
                        const body = node.childForFieldName("body");
                        if (body) {
                            scopeStack.push(nameNode.text);
                            for (let i = 0; i < body.namedChildCount; i++) {
                                const c = body.namedChild(i);
                                if (c)
                                    visit(c);
                            }
                            scopeStack.pop();
                        }
                    }
                }
                return;
            }
            case "impl_item": {
                const typeNode = node.childForFieldName("type");
                const traitNode = node.childForFieldName("trait");
                const typeName = typeNode ? cleanIdent(typeNode.text) : null;
                if (typeName && traitNode) {
                    extendsList.push({
                        childQualifiedName: typeName,
                        baseName: cleanIdent(traitNode.text).split("::").pop(),
                        kind: "implements",
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                const body = node.childForFieldName("body");
                if (typeName && body) {
                    scopeStack.push(typeName);
                    for (let i = 0; i < body.namedChildCount; i++) {
                        const c = body.namedChild(i);
                        if (c)
                            visit(c);
                    }
                    scopeStack.pop();
                    return;
                }
                break;
            }
            case "function_item":
            case "function_signature_item": {
                const nameNode = node.childForFieldName("name");
                if (nameNode) {
                    const leaf = nameNode.text;
                    const qn = scopeStack.length > 0 ? `${scopeStack.join(".")}.${leaf}` : leaf;
                    const lineStart = node.startPosition.row + 1;
                    const lineEnd = node.endPosition.row + 1;
                    symbols.push({
                        qualifiedName: qn,
                        leafName: leaf,
                        kind: scopeStack.length > 0 ? "method" : "function",
                        lineStart,
                        lineEnd,
                        signature: extractSignature(node, lines),
                        doc: extractLeadingDoc(node, lines),
                        bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                        scopePath: [...scopeStack],
                        exported: isPub(node),
                    });
                    const body = node.childForFieldName("body");
                    if (body) {
                        callableStack.push(qn);
                        typeEnv.push();
                        bindRustParams(node);
                        visit(body);
                        typeEnv.pop();
                        callableStack.pop();
                    }
                    return;
                }
                break;
            }
            case "let_declaration": {
                const pat = node.childForFieldName("pattern");
                const typeNode = node.childForFieldName("type");
                const val = node.childForFieldName("value");
                if (val)
                    visit(val);
                const varName = pat?.type === "identifier" ? pat.text : pat?.namedChildren.find((c) => c.type === "identifier")?.text;
                if (varName) {
                    typeEnv.declareLocal(varName);
                    if (typeNode)
                        typeEnv.bind(varName, typeNode.text);
                    else
                        typeEnv.bind(varName, inferRustExprType(val));
                }
                return;
            }
            case "assignment_expression": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (right)
                    visit(right);
                if (left?.type === "identifier") {
                    typeEnv.bind(left.text, inferRustExprType(right));
                }
                else if (left) {
                    visit(left);
                }
                return;
            }
            case "call_expression": {
                const fn = node.childForFieldName("function");
                const cond = extractEnclosingCondition(node);
                if (fn?.type === "identifier") {
                    const isLocal = typeEnv.hasLocal(fn.text);
                    calls.push({
                        callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                        receiver: null,
                        ...(isLocal ? { calleeIsLocal: true } : {}),
                        ...(cond ? { condition: cond } : {}),
                        callee: fn.text,
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                else if (fn?.type === "field_expression") {
                    const val = fn.childForFieldName("value");
                    const field = fn.childForFieldName("field");
                    if (field) {
                        const rec = val?.type === "self" ? "self" : val?.type === "identifier" ? val.text : null;
                        const recType = rec && rec !== "self" ? typeEnv.lookup(rec) : null;
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver: rec,
                            ...(recType ? { receiverType: recType } : {}),
                            ...(cond ? { condition: cond } : {}),
                            callee: field.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                }
                else if (fn?.type === "scoped_identifier") {
                    const parts = fn.text.split("::");
                    const callee = parts.pop();
                    const rawRec = parts.pop() ?? null;
                    const receiver = rawRec === "Self" ? "self" : rawRec;
                    const recType = rawRec === "Self"
                        ? (scopeStack[scopeStack.length - 1] ?? null)
                        : rawRec && isPascalTypeName(rawRec)
                            ? rawRec
                            : null;
                    calls.push({
                        callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                        receiver,
                        ...(recType ? { receiverType: recType } : {}),
                        ...(cond ? { condition: cond } : {}),
                        callee,
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                break;
            }
        }
        for (let i = 0; i < node.namedChildCount; i++) {
            const c = node.namedChild(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
// ─── Generic Walker (Java, C, C++) ──────────────────────────────────
function walkGeneric(root, lines, symbols, imports, extendsList, calls) {
    const scopeStack = [];
    const callableStack = [];
    const visit = (node) => {
        const t = node.type;
        if (t === "preproc_include") {
            const pathNode = node.childForFieldName("path");
            if (pathNode) {
                const spec = pathNode.text.replace(/^["<]|[">]$/g, "");
                imports.push({
                    specifier: spec,
                    bindings: [],
                    isRelative: pathNode.text.startsWith('"'),
                    lineNumber: node.startPosition.row + 1,
                });
            }
            return;
        }
        if (t === "import_declaration") {
            const text = node.text.replace(/^import\s+(static\s+)?/, "").replace(/;$/, "").trim();
            if (text) {
                const leaf = text.split(".").pop() ?? text;
                imports.push({
                    specifier: text,
                    bindings: [{ imported: leaf, local: leaf }],
                    isRelative: false,
                    lineNumber: node.startPosition.row + 1,
                });
            }
            return;
        }
        if (t === "class_declaration" || t === "class_specifier" || t === "struct_specifier" || t === "interface_declaration" || t === "enum_declaration") {
            const nameNode = node.childForFieldName("name");
            if (nameNode) {
                const kind = t === "struct_specifier" ? "struct" : t === "interface_declaration" ? "interface" : t === "enum_declaration" ? "enum" : "class";
                const leaf = nameNode.text;
                const qn = scopeStack.length > 0 ? `${scopeStack.join(".")}.${leaf}` : leaf;
                const lineStart = node.startPosition.row + 1;
                const lineEnd = node.endPosition.row + 1;
                symbols.push({
                    qualifiedName: qn,
                    leafName: leaf,
                    kind,
                    lineStart,
                    lineEnd,
                    signature: extractSignature(node, lines),
                    doc: extractLeadingDoc(node, lines),
                    bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                    scopePath: [...scopeStack],
                    exported: true,
                });
                const superCls = node.childForFieldName("superclass");
                if (superCls) {
                    const base = cleanIdent(superCls.text.replace(/^extends\s+/, ""));
                    if (base)
                        extendsList.push({ childQualifiedName: qn, baseName: base, kind: "extends", lineNumber: superCls.startPosition.row + 1 });
                }
                scopeStack.push(leaf);
                const body = node.childForFieldName("body");
                if (body)
                    visit(body);
                scopeStack.pop();
                return;
            }
        }
        if (t === "function_definition" || t === "method_declaration") {
            const nameNode = node.childForFieldName("name") ??
                node.childForFieldName("declarator")?.childForFieldName("declarator");
            const leaf = nameNode?.text.replace(/^[*&]+/, "");
            if (leaf) {
                const qn = scopeStack.length > 0 ? `${scopeStack.join(".")}.${leaf}` : leaf;
                const lineStart = node.startPosition.row + 1;
                const lineEnd = node.endPosition.row + 1;
                symbols.push({
                    qualifiedName: qn,
                    leafName: leaf,
                    kind: scopeStack.length > 0 ? "method" : "function",
                    lineStart,
                    lineEnd,
                    signature: extractSignature(node, lines),
                    doc: extractLeadingDoc(node, lines),
                    bodyHash: makeBodyHash(lines, lineStart, lineEnd),
                    scopePath: [...scopeStack],
                    exported: true,
                });
                callableStack.push(qn);
                const body = node.childForFieldName("body");
                if (body)
                    visit(body);
                callableStack.pop();
                return;
            }
        }
        if (t === "call_expression" || t === "method_invocation") {
            const fn = node.childForFieldName("function") ?? node.childForFieldName("name");
            if (fn) {
                const callee = fn.text.split(/[.:]/).pop() ?? fn.text;
                calls.push({
                    callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                    receiver: null,
                    callee,
                    lineNumber: node.startPosition.row + 1,
                });
            }
        }
        for (let i = 0; i < node.namedChildCount; i++) {
            const c = node.namedChild(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
// ─── Public Entry Point ─────────────────────────────────────────────
/** Bump whenever parser extraction semantics change so CAS invalidates cleanly. */
export const PARSER_VERSION = "v2.5";
/**
 * Deterministic CAS cache key incorporating parser version, grammar language,
 * and raw file bytes. Prevents cross-language collisions (e.g. renaming
 * `same.ts` -> `same.py` with identical bytes).
 */
export function computeCasKey(language, contentBytes) {
    return createHash("sha256")
        .update(PARSER_VERSION)
        .update("\0")
        .update(language)
        .update("\0")
        .update(contentBytes)
        .digest("hex");
}
/**
 * Parse raw file bytes into immutable `CasFileFacts`.
 * Pure function of `(parserVersion, language, contentBytes)` — safe to cache forever by `fileHash`.
 */
export function parseFileContent(relPath, contentBytes, precomputedHash) {
    const config = getLanguageConfig(relPath);
    if (!config)
        return null;
    const fileHash = precomputedHash ?? computeCasKey(config.name, contentBytes);
    const source = contentBytes.toString("utf-8");
    const lines = source.split("\n");
    let grammar;
    try {
        grammar = loadGrammar(config.grammarPackage, config.name);
    }
    catch {
        return null;
    }
    const parser = getParser();
    parser.setLanguage(grammar);
    const tree = parser.parse(source);
    const symbols = [];
    const imports = [];
    const extendsList = [];
    const calls = [];
    if (config.name === "typescript" || config.name === "tsx" || config.name === "javascript") {
        walkTS(tree.rootNode, lines, symbols, imports, extendsList, calls);
    }
    else if (config.name === "python") {
        walkPython(tree.rootNode, lines, symbols, imports, extendsList, calls);
    }
    else if (config.name === "go") {
        walkGo(tree.rootNode, lines, symbols, imports, extendsList, calls);
    }
    else if (config.name === "rust") {
        walkRust(tree.rootNode, lines, symbols, imports, extendsList, calls);
    }
    else {
        walkGeneric(tree.rootNode, lines, symbols, imports, extendsList, calls);
    }
    const outlineText = buildOutlineText({ imports, symbols, extendsList, calls });
    return {
        fileHash,
        language: config.name,
        lineCount: lines.length,
        outlineText,
        symbols,
        imports,
        extendsList,
        calls,
    };
}
//# sourceMappingURL=parser.js.map