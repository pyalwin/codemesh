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
import type { CasImport } from "../engine/types.js";
export declare class ImportResolver {
    private readonly projectRoot;
    private readonly knownFiles;
    private readonly exts;
    private readonly tsBaseUrl;
    private readonly tsAliases;
    private readonly pythonRoots;
    private readonly filesByDir;
    constructor(projectRoot: string, knownFiles: Iterable<string>);
    resolve(imp: CasImport, fromPath: string, language: string): string | null;
    private resolveJsTs;
    private probeJsTs;
    private resolvePython;
    private probePython;
    private resolveRust;
    private resolveGo;
    private probePath;
    private joinPosix;
    private cleanPosix;
    private detectPythonRoots;
    private loadTsConfig;
}
