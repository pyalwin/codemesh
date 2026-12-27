/**
 * Language-aware cross-file import resolver.
 *
 * Resolves imports for:
 * - TypeScript / JavaScript: relative paths, ESM `.js -> .ts/.tsx` mapping,
 *   `index.*`, and `tsconfig.json` `baseUrl` / `paths` aliases.
 * - Python: relative dotted imports (`.foo`, `..bar`) AND absolute package
 *   imports (`from pkg.sub.mod import X` -> `pkg/sub/mod.py` or `__init__.py`).
 * - Go: internal package directory suffixes matching project paths.
 * - Rust: `crate::a::b`, `super::a`, `self::a` -> `.rs` / `mod.rs`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { getSupportedExtensions } from "./languages.js";
export class ImportResolver {
    projectRoot;
    knownFiles;
    exts;
    tsBaseUrl;
    tsAliases;
    pythonRoots;
    filesByDir;
    constructor(projectRoot, knownFiles) {
        this.projectRoot = projectRoot;
        this.knownFiles = new Set(knownFiles);
        this.exts = getSupportedExtensions();
        const tsConfig = this.loadTsConfig();
        this.tsBaseUrl = tsConfig.baseUrl;
        this.tsAliases = tsConfig.aliases;
        this.pythonRoots = this.detectPythonRoots();
        this.filesByDir = new Map();
        for (const f of this.knownFiles) {
            const dir = dirname(f) === "." ? "" : dirname(f);
            const list = this.filesByDir.get(dir) ?? [];
            list.push(f);
            this.filesByDir.set(dir, list);
        }
    }
    resolve(imp, fromPath, language) {
        if (language === "typescript" || language === "tsx" || language === "javascript") {
            return this.resolveJsTs(imp.specifier, fromPath);
        }
        if (language === "python") {
            return this.resolvePython(imp, fromPath);
        }
        if (language === "rust") {
            return this.resolveRust(imp.specifier, fromPath);
        }
        if (language === "go") {
            return this.resolveGo(imp.specifier);
        }
        if (imp.isRelative) {
            return this.probePath(this.joinPosix(dirname(fromPath), imp.specifier));
        }
        return null;
    }
    // ─── TypeScript / JavaScript ──────────────────────────────────────
    resolveJsTs(specifier, fromPath) {
        if (specifier.startsWith(".")) {
            const base = this.joinPosix(dirname(fromPath), specifier);
            return this.probeJsTs(base);
        }
        // Check tsconfig paths aliases (e.g. `@/utils/foo` -> `src/utils/foo`)
        for (const alias of this.tsAliases) {
            if (specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix)) {
                const middle = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
                for (const target of alias.targets) {
                    const expanded = target.replace("*", middle);
                    const candidate = this.tsBaseUrl ? this.joinPosix(this.tsBaseUrl, expanded) : expanded;
                    const hit = this.probeJsTs(candidate);
                    if (hit)
                        return hit;
                }
            }
        }
        if (this.tsBaseUrl) {
            const hit = this.probeJsTs(this.joinPosix(this.tsBaseUrl, specifier));
            if (hit)
                return hit;
        }
        return null;
    }
    probeJsTs(candidate) {
        const clean = this.cleanPosix(candidate);
        if (this.knownFiles.has(clean))
            return clean;
        // ESM TypeScript imports write `.js` / `.jsx` / `.mjs` / `.cjs` pointing to `.ts` / `.tsx`
        const esmSwap = clean.replace(/\.(mjs|cjs|jsx|js)$/, "");
        if (esmSwap !== clean) {
            for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"]) {
                if (this.knownFiles.has(esmSwap + ext))
                    return esmSwap + ext;
            }
        }
        for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs"]) {
            if (this.knownFiles.has(clean + ext))
                return clean + ext;
        }
        for (const ext of [".ts", ".tsx", ".js", ".jsx"]) {
            const idx = clean ? `${clean}/index${ext}` : `index${ext}`;
            if (this.knownFiles.has(idx))
                return idx;
        }
        return null;
    }
    // ─── Python ───────────────────────────────────────────────────────
    resolvePython(imp, fromPath) {
        const spec = imp.specifier.trim();
        if (!spec)
            return null;
        // Relative Python import: `.foo`, `..bar`, or bare `.` with bindings (`from . import fields`)
        if (spec.startsWith(".")) {
            let dots = 0;
            while (dots < spec.length && spec[dots] === ".")
                dots++;
            let baseDir = dirname(fromPath);
            if (baseDir === ".")
                baseDir = "";
            for (let i = 1; i < dots; i++) {
                baseDir = dirname(baseDir);
                if (baseDir === ".")
                    baseDir = "";
            }
            const rest = spec.slice(dots).replace(/\./g, "/");
            const base = rest ? (baseDir ? `${baseDir}/${rest}` : rest) : baseDir;
            const direct = this.probePython(base);
            if (direct)
                return direct;
            // `from . import submodule` -> try resolving first binding as sibling module
            for (const b of imp.bindings) {
                if (b.imported && b.imported !== "*") {
                    const sub = base ? `${base}/${b.imported}` : b.imported;
                    const hit = this.probePython(sub);
                    if (hit)
                        return hit;
                }
            }
            return null;
        }
        // Absolute package import: `pydantic._internal._fields`
        const relMod = spec.replace(/\./g, "/");
        for (const root of this.pythonRoots) {
            const candidate = root ? `${root}/${relMod}` : relMod;
            const hit = this.probePython(candidate);
            if (hit)
                return hit;
            // `from pkg.sub import mod` where `mod` is itself a file under `pkg/sub/mod.py`
            for (const b of imp.bindings) {
                if (b.imported && b.imported !== "*") {
                    const subHit = this.probePython(`${candidate}/${b.imported}`);
                    if (subHit)
                        return subHit;
                }
            }
        }
        return null;
    }
    probePython(modulePath) {
        const clean = this.cleanPosix(modulePath);
        if (!clean)
            return null;
        for (const candidate of [`${clean}.py`, `${clean}.pyi`, `${clean}/__init__.py`, `${clean}/__init__.pyi`]) {
            if (this.knownFiles.has(candidate))
                return candidate;
        }
        return null;
    }
    // ─── Rust ─────────────────────────────────────────────────────────
    resolveRust(specifier, fromPath) {
        const parts = specifier.split("::").filter(Boolean);
        if (parts.length === 0)
            return null;
        let baseDir = "";
        let rest = parts;
        if (parts[0] === "crate") {
            baseDir = this.knownFiles.has("src/lib.rs") || this.knownFiles.has("src/main.rs") ? "src" : "";
            rest = parts.slice(1);
        }
        else if (parts[0] === "self") {
            baseDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
            rest = parts.slice(1);
        }
        else if (parts[0] === "super") {
            const cur = dirname(fromPath) === "." ? "" : dirname(fromPath);
            baseDir = dirname(cur) === "." ? "" : dirname(cur);
            rest = parts.slice(1);
        }
        else {
            // `mod foo;` sibling or crate root
            baseDir = dirname(fromPath) === "." ? "" : dirname(fromPath);
        }
        // Try progressively shorter prefixes (since last segment may be a symbol, not a file)
        for (let len = rest.length; len >= 1; len--) {
            const sub = rest.slice(0, len).join("/");
            const candidate = baseDir ? `${baseDir}/${sub}` : sub;
            for (const probe of [`${candidate}.rs`, `${candidate}/mod.rs`]) {
                const clean = this.cleanPosix(probe);
                if (this.knownFiles.has(clean))
                    return clean;
            }
        }
        return null;
    }
    // ─── Go ───────────────────────────────────────────────────────────
    resolveGo(specifier) {
        const clean = specifier.replace(/^["']|["']$/g, "");
        const parts = clean.split("/").filter(Boolean);
        for (let start = 0; start < parts.length; start++) {
            const dir = parts.slice(start).join("/");
            const files = this.filesByDir.get(dir);
            if (files) {
                const goFile = files.find((f) => f.endsWith(".go") && !f.endsWith("_test.go"));
                if (goFile)
                    return goFile;
            }
        }
        return null;
    }
    // ─── Helpers ──────────────────────────────────────────────────────
    probePath(candidate) {
        const clean = this.cleanPosix(candidate);
        if (this.knownFiles.has(clean))
            return clean;
        for (const ext of this.exts) {
            if (this.knownFiles.has(clean + ext))
                return clean + ext;
        }
        return null;
    }
    joinPosix(a, b) {
        const joined = !a || a === "." ? b : `${a}/${b}`;
        return this.cleanPosix(joined);
    }
    cleanPosix(p) {
        return normalize(p).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    }
    detectPythonRoots() {
        const roots = new Set([""]);
        for (const f of this.knownFiles) {
            if (f.startsWith("src/") && f.endsWith(".py"))
                roots.add("src");
            if (f.startsWith("lib/") && f.endsWith(".py"))
                roots.add("lib");
        }
        return [...roots];
    }
    loadTsConfig() {
        const aliases = [];
        let baseUrl = null;
        const cfgPath = join(this.projectRoot, "tsconfig.json");
        if (!existsSync(cfgPath))
            return { baseUrl, aliases };
        try {
            // Strip single-line and block comments so JSONC tsconfig parses cleanly
            const raw = readFileSync(cfgPath, "utf-8")
                .replace(/\/\*[\s\S]*?\*\//g, "")
                .replace(/^\s*\/\/.*$/gm, "")
                .replace(/,\s*([}\]])/g, "$1");
            const parsed = JSON.parse(raw);
            const co = parsed.compilerOptions;
            if (co?.baseUrl)
                baseUrl = this.cleanPosix(co.baseUrl);
            if (co?.paths) {
                for (const [pattern, targets] of Object.entries(co.paths)) {
                    const star = pattern.indexOf("*");
                    const prefix = star === -1 ? pattern : pattern.slice(0, star);
                    const suffix = star === -1 ? "" : pattern.slice(star + 1);
                    aliases.push({ prefix, suffix, targets });
                }
            }
        }
        catch {
            // Ignore malformed tsconfig
        }
        return { baseUrl, aliases };
    }
}
//# sourceMappingURL=import-resolver.js.map