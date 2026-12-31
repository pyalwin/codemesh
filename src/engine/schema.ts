/**
 * SQLite WAL schema for Codemesh v2 (CAS + MVCC).
 *
 * All hot-path queries operate on strictly typed columns with partial live
 * indexes (`WHERE xmax IS NULL`), avoiding untyped JSON extraction.
 */

import type Database from "better-sqlite3";

export const SCHEMA_VERSION = 5;

export function applySchema(db: Database.Database): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS engine_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- ═══ LAYER A: IMMUTABLE CONTENT-ADDRESSED FACT STORE (CAS) ═══
    CREATE TABLE IF NOT EXISTS cas_files (
      file_hash    TEXT PRIMARY KEY,
      language     TEXT NOT NULL,
      line_count   INTEGER NOT NULL,
      outline_text TEXT NOT NULL,
      facts_json   TEXT NOT NULL,
      created_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cas_symbols (
      file_hash      TEXT NOT NULL REFERENCES cas_files(file_hash) ON DELETE CASCADE,
      ord            INTEGER NOT NULL,
      qualified_name TEXT NOT NULL,
      leaf_name      TEXT NOT NULL,
      kind           TEXT NOT NULL,
      line_start     INTEGER NOT NULL,
      line_end       INTEGER NOT NULL,
      signature      TEXT NOT NULL,
      doc            TEXT NOT NULL DEFAULT '',
      body_hash      TEXT NOT NULL,
      scope_path     TEXT NOT NULL DEFAULT '[]',
      exported       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (file_hash, ord)
    );

    -- ═══ LAYER B: MVCC TRANSACTION LOG & WORKSPACE SNAPSHOTS ═══
    CREATE TABLE IF NOT EXISTS transactions (
      tx_id      INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_tx  INTEGER,
      git_head   TEXT,
      kind       TEXT NOT NULL,
      summary    TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tx_files (
      row_id       INTEGER PRIMARY KEY AUTOINCREMENT,
      path         TEXT NOT NULL,
      file_hash    TEXT NOT NULL REFERENCES cas_files(file_hash),
      language     TEXT NOT NULL,
      mtime_ms     REAL NOT NULL,
      size         INTEGER NOT NULL,
      line_count   INTEGER NOT NULL,
      pagerank     REAL NOT NULL DEFAULT 0,
      churn_count  INTEGER NOT NULL DEFAULT 0,
      last_changed TEXT,
      xmin         INTEGER NOT NULL,
      xmax         INTEGER,
      UNIQUE(path, xmin)
    );
    CREATE INDEX IF NOT EXISTS idx_tx_files_live ON tx_files(path) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_files_vis  ON tx_files(xmin, xmax, path);
    CREATE INDEX IF NOT EXISTS idx_tx_files_hash ON tx_files(file_hash);

    CREATE TABLE IF NOT EXISTS tx_symbols (
      row_id      INTEGER PRIMARY KEY AUTOINCREMENT,
      id          TEXT NOT NULL,
      path        TEXT NOT NULL,
      name        TEXT NOT NULL,
      leaf_name   TEXT NOT NULL,
      kind        TEXT NOT NULL,
      line_start  INTEGER NOT NULL,
      line_end    INTEGER NOT NULL,
      signature   TEXT NOT NULL,
      doc         TEXT NOT NULL DEFAULT '',
      body_hash   TEXT NOT NULL,
      exported    INTEGER NOT NULL DEFAULT 0,
      pagerank    REAL NOT NULL DEFAULT 0,
      xmin        INTEGER NOT NULL,
      xmax        INTEGER,
      UNIQUE(id, xmin)
    );
    CREATE INDEX IF NOT EXISTS idx_tx_sym_live_id   ON tx_symbols(id) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_sym_live_path ON tx_symbols(path, line_start) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_sym_live_name ON tx_symbols(name) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_sym_live_leaf ON tx_symbols(leaf_name) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_sym_vis_path  ON tx_symbols(path, xmin, xmax);
    CREATE INDEX IF NOT EXISTS idx_tx_sym_vis_id    ON tx_symbols(id, xmin, xmax);
    CREATE INDEX IF NOT EXISTS idx_tx_sym_body      ON tx_symbols(body_hash);

    CREATE TABLE IF NOT EXISTS tx_edges (
      row_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      id         TEXT NOT NULL,
      type       TEXT NOT NULL,
      from_id    TEXT NOT NULL,
      to_id      TEXT NOT NULL,
      from_path  TEXT NOT NULL,
      to_path    TEXT NOT NULL,
      confidence TEXT NOT NULL DEFAULT 'resolved',
      data       TEXT,
      xmin       INTEGER NOT NULL,
      xmax       INTEGER,
      UNIQUE(id, xmin)
    );
    CREATE INDEX IF NOT EXISTS idx_tx_edge_live_from ON tx_edges(from_id, type) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_edge_live_to   ON tx_edges(to_id, type) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_edge_live_fp   ON tx_edges(from_path) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_edge_live_tp   ON tx_edges(to_path) WHERE xmax IS NULL;
    CREATE INDEX IF NOT EXISTS idx_tx_edge_vis_from  ON tx_edges(from_id, type, xmin, xmax);
    CREATE INDEX IF NOT EXISTS idx_tx_edge_vis_to    ON tx_edges(to_id, type, xmin, xmax);

    -- ═══ LIVE SEARCH INDEXES (FTS5 + TRIGRAMS) ═══
    CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
      symbol_id UNINDEXED,
      path,
      name,
      leaf_name,
      signature,
      doc,
      tokenize='porter unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS symbols_trigram_fts USING fts5(
      symbol_id UNINDEXED,
      name,
      leaf_name,
      tokenize='trigram'
    );

    -- ═══ CONTENT-ADDRESSED AGENT MEMORY (NOTES) ═══
    CREATE TABLE IF NOT EXISTS memory_notes (
      note_id          TEXT PRIMARY KEY,
      target_id        TEXT NOT NULL,
      target_path      TEXT NOT NULL,
      target_body_hash TEXT,
      target_file_hash TEXT,
      content          TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'verified',
      created_tx       INTEGER NOT NULL,
      author           TEXT NOT NULL DEFAULT 'agent',
      created_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notes_target ON memory_notes(target_id);
    CREATE INDEX IF NOT EXISTS idx_notes_path   ON memory_notes(target_path);

    -- ═══ SESSIONS & READ LEDGER (WATERMARKS + HARNESS SEAM) ═══
    CREATE TABLE IF NOT EXISTS sessions (
      session_id    TEXT PRIMARY KEY,
      last_seen_tx  INTEGER NOT NULL,
      context_epoch TEXT NOT NULL DEFAULT 'default',
      active        INTEGER NOT NULL DEFAULT 1,
      updated_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS read_ledger (
      session_id  TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      path        TEXT NOT NULL,
      line_start  INTEGER NOT NULL,
      line_end    INTEGER NOT NULL,
      tx_id       INTEGER NOT NULL,
      body_hash   TEXT NOT NULL,
      read_at     TEXT NOT NULL,
      PRIMARY KEY (session_id, path, line_start, line_end)
    );

    CREATE TABLE IF NOT EXISTS investigate_ledger (
      session_id    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      target_id     TEXT NOT NULL,
      intent        TEXT NOT NULL,
      metadata_hash TEXT NOT NULL,
      tx_id         INTEGER NOT NULL,
      delivered_at  TEXT NOT NULL,
      PRIMARY KEY (session_id, target_id, intent)
    );

    -- ═══ EXTERNAL OBSERVATION ARCHIVE & CONTEXT MANAGER (v2.5) ═══
    CREATE TABLE IF NOT EXISTS observations (
      session_id    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      obs_id        TEXT NOT NULL,
      seq           INTEGER NOT NULL,
      tx_id         INTEGER NOT NULL,
      kind          TEXT NOT NULL,
      command       TEXT,
      raw_text      TEXT NOT NULL,
      raw_bytes     INTEGER NOT NULL,
      summary_text  TEXT NOT NULL,
      summary_json  TEXT NOT NULL,
      summary_bytes INTEGER NOT NULL,
      created_at    TEXT NOT NULL,
      PRIMARY KEY (session_id, obs_id)
    );
    CREATE INDEX IF NOT EXISTS idx_obs_session ON observations(session_id, seq);

    CREATE TABLE IF NOT EXISTS context_state (
      session_id      TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      task_prompt     TEXT NOT NULL,
      system_rules    TEXT NOT NULL DEFAULT '',
      atlas_snapshot  TEXT NOT NULL DEFAULT '',
      checkpoint_text TEXT NOT NULL DEFAULT '',
      checkpoint_turn INTEGER NOT NULL DEFAULT 0,
      checkpoint_tx   INTEGER NOT NULL DEFAULT 0,
      turn_count      INTEGER NOT NULL DEFAULT 0,
      l1_budget       INTEGER NOT NULL DEFAULT 4096,
      l2_budget       INTEGER NOT NULL DEFAULT 4096,
      l3_budget       INTEGER NOT NULL DEFAULT 24576,
      updated_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS context_entries (
      entry_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id   TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      kind         TEXT NOT NULL,
      content      TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'active',
      created_turn INTEGER NOT NULL,
      updated_turn INTEGER NOT NULL,
      created_tx   INTEGER NOT NULL,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ctx_entries_session ON context_entries(session_id, kind, status);

    CREATE TABLE IF NOT EXISTS working_set (
      session_id     TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      target         TEXT NOT NULL,
      path           TEXT NOT NULL,
      symbol_id      TEXT,
      line_start     INTEGER NOT NULL,
      line_end       INTEGER NOT NULL,
      content_hash   TEXT NOT NULL,
      pinned         INTEGER NOT NULL DEFAULT 0,
      state          TEXT NOT NULL DEFAULT 'active',
      added_turn     INTEGER NOT NULL,
      last_used_turn INTEGER NOT NULL,
      evicted_turn   INTEGER,
      evicted_tx     INTEGER,
      added_tx       INTEGER NOT NULL,
      updated_at     TEXT NOT NULL,
      PRIMARY KEY (session_id, target)
    );
    CREATE INDEX IF NOT EXISTS idx_working_set_session ON working_set(session_id, state, last_used_turn);

    CREATE TABLE IF NOT EXISTS proxy_rewrites (
      session_id      TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      rewrite_key     TEXT NOT NULL,
      rewritten_text  TEXT,
      obs_id          TEXT,
      raw_bytes       INTEGER NOT NULL,
      rewritten_bytes INTEGER NOT NULL,
      created_at      TEXT NOT NULL,
      PRIMARY KEY (session_id, rewrite_key)
    );

    -- ═══ MATERIALIZED VIEW CACHE (ATLAS BY TX) ═══
    CREATE TABLE IF NOT EXISTS view_cache (
      cache_key  TEXT PRIMARY KEY,
      tx_id      INTEGER NOT NULL,
      payload    TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- ═══ UNRESOLVED IMPORTS (INVALIDATE IMPORTERS WHEN TARGET FILE IS CREATED) ═══
    CREATE TABLE IF NOT EXISTS unresolved_imports (
      from_path   TEXT NOT NULL,
      specifier   TEXT NOT NULL,
      is_relative INTEGER NOT NULL DEFAULT 0,
      language    TEXT NOT NULL,
      PRIMARY KEY (from_path, specifier)
    );
    CREATE INDEX IF NOT EXISTS idx_unresolved_from ON unresolved_imports(from_path);
  `);

  db.prepare("INSERT OR REPLACE INTO engine_meta (key, value) VALUES ('schema_version', ?)")
    .run(String(SCHEMA_VERSION));
}
