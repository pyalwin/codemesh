/**
 * SQLite WAL schema for Codemesh v2 (CAS + MVCC).
 *
 * All hot-path queries operate on strictly typed columns with partial live
 * indexes (`WHERE xmax IS NULL`), avoiding untyped JSON extraction.
 */
import type Database from "better-sqlite3";
export declare const SCHEMA_VERSION = 5;
export declare function applySchema(db: Database.Database): void;
