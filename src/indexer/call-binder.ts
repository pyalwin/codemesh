/**
 * Import-aware, receiver-aware, and extends-aware structural edge resolver.
 *
 * Emits typed `imports`, `extends`, and `calls` edges with explicit confidence:
 * - `resolved`: proven via same-file scope, `self`/`this` + extends chain, or explicit import bindings.
 * - `inferred`: unique global match across the codebase (ambiguous globals are never blindly mislinked).
 */

import type { CasFileFacts, EdgeConfidence, TxEdge, TxSymbol } from "../engine/types.js";
import { ImportResolver } from "./import-resolver.js";

const BUILTIN_NOISE = new Set([
  "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "isinstance",
  "issubclass", "hasattr", "getattr", "setattr", "super", "type", "print", "range",
  "enumerate", "zip", "min", "max", "sum", "any", "all", "sorted", "reversed", "repr",
  "id", "hash", "iter", "next", "open", "format", "abs", "round", "chr", "ord",
  "log", "warn", "error", "info", "debug", "push", "pop", "shift", "unshift", "map",
  "filter", "reduce", "forEach", "find", "some", "every", "slice", "splice", "join",
  "split", "trim", "includes", "indexOf", "startsWith", "endsWith", "replace", "match",
  "get", "set", "has", "delete", "add", "clear", "keys", "values", "entries", "toString",
  "valueOf", "parse", "stringify", "from", "isArray", "assign", "freeze", "keys",
  "Error", "TypeError", "ValueError", "KeyError", "RuntimeError", "AttributeError",
  "Promise", "Array", "Object", "Map", "Set", "Number", "String", "Boolean", "Date",
  "RegExp", "JSON", "Math", "Buffer", "require", "fetch", "setTimeout", "clearTimeout",
]);

export interface FileResolutionUnit {
  path: string;
  facts: CasFileFacts;
  symbols: Array<Omit<TxSymbol, "xmin" | "xmax">>;
}

/**
 * Assign canonical, stable symbol IDs (`symbol:<path>:<qualifiedName>`).
 * Adds `@L<lineStart>` ONLY when two symbols share the same qualified name in one file,
 * so ordinary symbols keep identical IDs across line shifts for MVCC diffing.
 */
export function materializeFileSymbols(path: string, facts: CasFileFacts): Array<Omit<TxSymbol, "xmin" | "xmax">> {
  const counts = new Map<string, number>();
  for (const s of facts.symbols) {
    counts.set(s.qualifiedName, (counts.get(s.qualifiedName) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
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

export interface SymbolStub {
  id: string;
  path: string;
  name: string;
  leafName: string;
  kind: TxSymbol["kind"];
}

export interface SymbolLookup {
  getByPath(path: string): SymbolStub[];
  findUniqueByName(langFam: string, name: string): SymbolStub | null;
  findUniqueMethodByLeaf(langFam: string, leaf: string): SymbolStub | null;
  findUniqueClassByName(langFam: string, leaf: string): SymbolStub | null;
}

export function languageFamilyForPath(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot).toLowerCase();
  if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "jsts";
  if ([".py", ".pyi"].includes(ext)) return "python";
  if (ext === ".go") return "go";
  if (ext === ".rs") return "rust";
  if (ext === ".java") return "java";
  if ([".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh"].includes(ext)) return "ccpp";
  return ext;
}

export class InMemorySymbolLookup implements SymbolLookup {
  private readonly byPath: Map<string, SymbolStub[]>;
  private readonly globalByLangAndName = new Map<string, SymbolStub | "AMBIGUOUS">();
  private readonly globalMethodsByLangAndLeaf = new Map<string, SymbolStub | "AMBIGUOUS">();
  private readonly globalClassesByLangAndName = new Map<string, SymbolStub | "AMBIGUOUS">();

  constructor(allSymbolsByPath: Map<string, SymbolStub[]>) {
    this.byPath = allSymbolsByPath;
    for (const [path, syms] of allSymbolsByPath) {
      const fam = languageFamilyForPath(path);
      for (const s of syms) {
        const k1 = `${fam}:${s.name}`;
        const prev = this.globalByLangAndName.get(k1);
        this.globalByLangAndName.set(k1, prev === undefined ? s : "AMBIGUOUS");
        if (s.kind === "method") {
          const km = `${fam}:${s.leafName}`;
          const prevM = this.globalMethodsByLangAndLeaf.get(km);
          this.globalMethodsByLangAndLeaf.set(km, prevM === undefined ? s : "AMBIGUOUS");
        }
        if (s.kind === "class" || s.kind === "interface" || s.kind === "struct") {
          const kc = `${fam}:${s.leafName}`;
          const prevCls = this.globalClassesByLangAndName.get(kc);
          this.globalClassesByLangAndName.set(kc, prevCls === undefined ? s : "AMBIGUOUS");
        }
      }
    }
  }

  getByPath(path: string): SymbolStub[] {
    return this.byPath.get(path) ?? [];
  }

  findUniqueByName(langFam: string, name: string): SymbolStub | null {
    const g = this.globalByLangAndName.get(`${langFam}:${name}`);
    return g && g !== "AMBIGUOUS" ? g : null;
  }

  findUniqueMethodByLeaf(langFam: string, leaf: string): SymbolStub | null {
    const g = this.globalMethodsByLangAndLeaf.get(`${langFam}:${leaf}`);
    return g && g !== "AMBIGUOUS" ? g : null;
  }

  findUniqueClassByName(langFam: string, leaf: string): SymbolStub | null {
    const g = this.globalClassesByLangAndName.get(`${langFam}:${leaf}`);
    return g && g !== "AMBIGUOUS" ? g : null;
  }
}

export interface UnresolvedImportRecord {
  fromPath: string;
  specifier: string;
  isRelative: boolean;
  language: string;
}

/**
 * Resolve `imports`, `extends`, and `calls` edges for `targetFiles` against the
 * workspace symbol lookup (either in-memory for full index or lazy SQLite for incremental sync).
 */
export function resolveEdgesForFiles(
  projectRoot: string,
  targetFiles: FileResolutionUnit[],
  allFilePaths: Iterable<string>,
  lookupInput: SymbolLookup | Map<string, SymbolStub[]>,
  unresolvedOut?: UnresolvedImportRecord[],
): Array<Omit<TxEdge, "xmin" | "xmax">> {
  const lookup: SymbolLookup =
    lookupInput instanceof Map ? new InMemorySymbolLookup(lookupInput) : lookupInput;
  const allPathsArr = [...allFilePaths];
  const allPathsSet = new Set(allPathsArr);
  const resolver = new ImportResolver(projectRoot, allPathsArr);
  const edges: Array<Omit<TxEdge, "xmin" | "xmax">> = [];
  const seenEdgeIds = new Set<string>();

  // Group `.go` files by directory so receiver calls on a Go struct defined across
  // multiple files in the same package resolve with `resolved` confidence.
  const goFilesByDir = new Map<string, string[]>();
  for (const p of allPathsArr) {
    if (!p.endsWith(".go")) continue;
    const slash = p.lastIndexOf("/");
    const dir = slash === -1 ? "." : p.slice(0, slash);
    const list = goFilesByDir.get(dir) ?? [];
    list.push(p);
    goFilesByDir.set(dir, list);
  }

  const pushEdge = (e: Omit<TxEdge, "xmin" | "xmax">): void => {
    if (seenEdgeIds.has(e.id)) return;
    seenEdgeIds.add(e.id);
    edges.push(e);
  };

  // Pass 1: Resolve imports & extends first so extends map is available for self/this calls
  const importedFilesByPath = new Map<string, Set<string>>();
  // localAlias -> { targetPath, importedName }
  const importBindingsByPath = new Map<string, Map<string, { targetPath: string; imported: string }>>();
  const extendsMap = new Map<string, Array<{ baseId: string; basePath: string; baseName: string }>>();

  for (const unit of targetFiles) {
    const impFiles = new Set<string>();
    const bindings = new Map<string, { targetPath: string; imported: string }>();
    importedFilesByPath.set(unit.path, impFiles);
    importBindingsByPath.set(unit.path, bindings);

    for (const imp of unit.facts.imports) {
      const resolvedPath = resolver.resolve(imp, unit.path, unit.facts.language);
      if (!resolvedPath) {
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
      if (resolvedPath === unit.path) continue;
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

      const pyPkgDir =
        unit.facts.language === "python" && resolvedPath.endsWith("/__init__.py")
          ? resolvedPath.slice(0, -"/__init__.py".length)
          : unit.facts.language === "python" && resolvedPath === "__init__.py"
            ? ""
            : null;

      for (const b of imp.bindings) {
        if (!b.local || b.local === "*") continue;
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
      if (!childSym) continue;

      let target: SymbolStub | undefined;
      let confidence: EdgeConfidence = "resolved";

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
          const hit = targetSyms.find(
            (s) => (s.kind === "class" || s.kind === "interface" || s.kind === "struct") && s.leafName === ex.baseName,
          );
          if (hit) {
            target = hit;
            break;
          }
        }
      }

      // 4. Unique global class/interface within same language family
      if (!target) {
        const fam = languageFamilyForPath(unit.path);
        const g = lookup.findUniqueClassByName(fam, ex.baseName);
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

  // Pass 2: Import-aware & receiver-aware call resolution
  for (const unit of targetFiles) {
    const unitFam = languageFamilyForPath(unit.path);
    const fileSyms = lookup.getByPath(unit.path);
    const localByName = new Map(fileSyms.map((s) => [s.name, s]));
    const localByLeaf = new Map<string, SymbolStub>();
    for (const s of fileSyms) {
      if (!localByLeaf.has(s.leafName)) localByLeaf.set(s.leafName, s);
    }

    const impFiles = importedFilesByPath.get(unit.path) ?? new Set<string>();
    const bindings = importBindingsByPath.get(unit.path) ?? new Map<string, { targetPath: string; imported: string }>();

    for (const call of unit.facts.calls) {
      const callerSym = call.callerQualifiedName ? localByName.get(call.callerQualifiedName) : undefined;
      const fromId = callerSym ? callerSym.id : `file:${unit.path}`;

      let target: SymbolStub | undefined;
      let confidence: EdgeConfidence = "resolved";

      // Strategy 1: self/this/cls (and Go method receiver) -> enclosing class/struct + same-package Go + 1-hop extends chain
      if ((call.receiver === "self" || call.receiver === "this" || call.receiver === "cls") && callerSym) {
        const classParts = callerSym.name.split(".");
        if (classParts.length >= 2) {
          const enclosingClass = classParts.slice(0, -1).join(".");
          const ownMethod = localByName.get(`${enclosingClass}.${call.callee}`);
          if (ownMethod) {
            target = ownMethod;
          } else {
            // Same-package Go methods may live in sibling .go files in the same directory
            if (unitFam === "go") {
              const slash = unit.path.lastIndexOf("/");
              const dir = slash === -1 ? "." : unit.path.slice(0, slash);
              for (const sib of goFilesByDir.get(dir) ?? []) {
                if (sib === unit.path) continue;
                const sibHit = lookup.getByPath(sib).find((s) => s.name === `${enclosingClass}.${call.callee}`);
                if (sibHit) {
                  target = sibHit;
                  break;
                }
              }
            }
            // Walk base classes from `extends`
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
          if (localClsMethod) target = localClsMethod;
        }
      }

      // Strategy 3: Bare call -> same file, then explicit import binding, then imported files
      if (!target && !call.receiver) {
        const localHit = localByName.get(call.callee) ?? localByLeaf.get(call.callee);
        if (localHit) {
          target = localHit;
        } else {
          const bound = bindings.get(call.callee);
          if (bound) {
            const targetSyms = lookup.getByPath(bound.targetPath);
            target = targetSyms.find((s) => s.name === bound.imported || s.leafName === bound.imported);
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

      // Strategy 4: Same-language-family unique match (explicitly marked `inferred`)
      // Builtin noise filter applies ONLY here — explicit imports & local symbols always resolve!
      if (!target && !BUILTIN_NOISE.has(call.callee)) {
        const g = call.receiver
          ? lookup.findUniqueMethodByLeaf(unitFam, call.callee)
          : lookup.findUniqueByName(unitFam, call.callee);
        if (g) {
          target = g;
          confidence = "inferred";
        }
      }

      if (target && target.id !== fromId) {
        pushEdge({
          id: `calls:${fromId}->${target.id}`,
          type: "calls",
          fromId,
          toId: target.id,
          fromPath: unit.path,
          toPath: target.path,
          confidence,
          data: { line: call.lineNumber },
        });
      }
    }
  }

  return edges;
}
