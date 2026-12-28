/**
 * Import-aware, receiver-aware, and extends-aware structural edge resolver.
 *
 * Emits typed `imports`, `extends`, and `calls` edges with explicit confidence:
 * - `resolved`: proven via same-file scope, `self`/`this` + extends chain, or explicit import bindings.
 * - `inferred`: unique global match across the codebase (ambiguous globals are never blindly mislinked).
 */
import type { CasFileFacts, TxEdge, TxSymbol } from "../engine/types.js";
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
export declare function materializeFileSymbols(path: string, facts: CasFileFacts): Array<Omit<TxSymbol, "xmin" | "xmax">>;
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
export declare function languageFamilyForPath(path: string): string;
export declare class InMemorySymbolLookup implements SymbolLookup {
    private readonly byPath;
    private readonly globalByLangAndName;
    private readonly globalMethodsByLangAndLeaf;
    private readonly globalClassesByLangAndName;
    constructor(allSymbolsByPath: Map<string, SymbolStub[]>);
    getByPath(path: string): SymbolStub[];
    findUniqueByName(langFam: string, name: string): SymbolStub | null;
    findUniqueMethodByLeaf(langFam: string, leaf: string): SymbolStub | null;
    findUniqueClassByName(langFam: string, leaf: string): SymbolStub | null;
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
export declare function resolveEdgesForFiles(projectRoot: string, targetFiles: FileResolutionUnit[], allFilePaths: Iterable<string>, lookupInput: SymbolLookup | Map<string, SymbolStub[]>, unresolvedOut?: UnresolvedImportRecord[]): Array<Omit<TxEdge, "xmin" | "xmax">>;
