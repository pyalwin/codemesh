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
/** Bump whenever parser extraction semantics change so CAS invalidates cleanly. */
export declare const PARSER_VERSION = "v2.2";
/**
 * Deterministic CAS cache key incorporating parser version, grammar language,
 * and raw file bytes. Prevents cross-language collisions (e.g. renaming
 * `same.ts` -> `same.py` with identical bytes).
 */
export declare function computeCasKey(language: string, contentBytes: Buffer): string;
/**
 * Parse raw file bytes into immutable `CasFileFacts`.
 * Pure function of `(parserVersion, language, contentBytes)` — safe to cache forever by `fileHash`.
 */
export declare function parseFileContent(relPath: string, contentBytes: Buffer, precomputedHash?: string): CasFileFacts | null;
