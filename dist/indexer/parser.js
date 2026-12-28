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
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body, false);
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
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body, false);
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "lexical_declaration":
            case "variable_declaration": {
                if (scopeStack.length === 0 && callableStack.length === 0) {
                    for (let i = 0; i < node.namedChildCount; i++) {
                        const decl = node.namedChild(i);
                        if (!decl || decl.type !== "variable_declarator")
                            continue;
                        const nameNode = decl.childForFieldName("name");
                        const val = decl.childForFieldName("value");
                        if (!nameNode || nameNode.type !== "identifier")
                            continue;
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
                    if (fn.type === "identifier") {
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver: null,
                            callee: fn.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                    else if (fn.type === "member_expression") {
                        const obj = fn.childForFieldName("object");
                        const prop = fn.childForFieldName("property");
                        if (prop) {
                            const rec = obj?.type === "this" ? "this" : obj?.type === "identifier" ? obj.text : null;
                            calls.push({
                                callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                                receiver: rec,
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
                    if (body) {
                        for (let i = 0; i < body.namedChildCount; i++) {
                            const c = body.namedChild(i);
                            if (c)
                                visit(c);
                        }
                    }
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "call": {
                const fn = node.childForFieldName("function");
                if (fn) {
                    if (fn.type === "identifier") {
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver: null,
                            callee: fn.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                    else if (fn.type === "attribute") {
                        const obj = fn.childForFieldName("object");
                        const attr = fn.childForFieldName("attribute");
                        if (attr) {
                            const rec = obj?.type === "identifier" ? obj.text : null;
                            calls.push({
                                callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                                receiver: rec,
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
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body);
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
                    const body = node.childForFieldName("body");
                    if (body)
                        visit(body);
                    receiverVarStack.pop();
                    callableStack.pop();
                    return;
                }
                break;
            }
            case "call_expression": {
                const fn = node.childForFieldName("function");
                if (fn?.type === "identifier") {
                    calls.push({
                        callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                        receiver: null,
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
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver,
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
                        visit(body);
                        callableStack.pop();
                    }
                    return;
                }
                break;
            }
            case "call_expression": {
                const fn = node.childForFieldName("function");
                if (fn?.type === "identifier") {
                    calls.push({
                        callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                        receiver: null,
                        callee: fn.text,
                        lineNumber: node.startPosition.row + 1,
                    });
                }
                else if (fn?.type === "field_expression") {
                    const val = fn.childForFieldName("value");
                    const field = fn.childForFieldName("field");
                    if (field) {
                        calls.push({
                            callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                            receiver: val?.type === "self" ? "self" : val?.type === "identifier" ? val.text : null,
                            callee: field.text,
                            lineNumber: node.startPosition.row + 1,
                        });
                    }
                }
                else if (fn?.type === "scoped_identifier") {
                    const parts = fn.text.split("::");
                    const callee = parts.pop();
                    const receiver = parts.pop() ?? null;
                    calls.push({
                        callerQualifiedName: callableStack[callableStack.length - 1] ?? null,
                        receiver,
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
export const PARSER_VERSION = "v2.1";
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