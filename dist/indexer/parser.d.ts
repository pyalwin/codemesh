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
import type { CasFileFacts } from "../engine/types.js";
/**
 * Parse raw file bytes into immutable `CasFileFacts`.
 * Pure function of `(relPath, contentBytes)` — safe to cache forever by `fileHash`.
 */
export declare function parseFileContent(relPath: string, contentBytes: Buffer, precomputedHash?: string): CasFileFacts | null;
