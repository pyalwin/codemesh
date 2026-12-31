/**
 * Core types for Codemesh v2 — CAS + MVCC Codebase Navigation Memory Engine.
 *
 * Layer A (CAS): Immutable structural facts keyed by content SHA-256 (`fileHash`).
 * Layer B (MVCC): Transactional workspace snapshots versioned with `(xmin, xmax)`.
 */

export type SymbolKind =
  | "class"
  | "interface"
  | "struct"
  | "enum"
  | "function"
  | "method"
  | "type"
  | "const"
  | "variable";

export type EdgeType = "imports" | "extends" | "calls" | "co_changes";
export type EdgeConfidence = "resolved" | "inferred";
export type TxKind = "full_index" | "incremental" | "auto_sync" | "note" | "git";
export type NoteStatus = "verified" | "hypothesis";

// ─── Layer A: Content-Addressed Fact Store (CAS) ────────────────────

export interface CasSymbol {
  qualifiedName: string;
  leafName: string;
  kind: SymbolKind;
  lineStart: number;
  lineEnd: number;
  signature: string;
  doc: string;
  bodyHash: string;
  scopePath: string[];
  exported: boolean;
}

export interface CasImportBinding {
  imported: string;
  local: string;
}

export interface CasImport {
  specifier: string;
  bindings: CasImportBinding[];
  isRelative: boolean;
  lineNumber: number;
}

export interface CasExtends {
  childQualifiedName: string;
  baseName: string;
  kind: "extends" | "implements";
  lineNumber: number;
}

export interface CallSite {
  line: number;
  condition?: string;
}

export interface CasCall {
  /** Enclosing callable symbol qualified name, or null for module-level calls. */
  callerQualifiedName: string | null;
  /** Receiver identifier if method/attribute call (e.g. "self", "this", "db"). */
  receiver: string | null;
  /** Locally inferred receiver type name from parameter annotations or constructors (e.g. "Context", "GlobBuilder"). */
  receiverType?: string | null;
  /** True when a bare call invokes a locally bound parameter or variable rather than a module/global callable. */
  calleeIsLocal?: boolean;
  /** Immediate enclosing control-flow guard (e.g. "if rep.passed and not setuponly", "except Exception", "finally"). */
  condition?: string;
  /** Bare callee identifier (e.g. "get_default", "validate"). */
  callee: string;
  lineNumber: number;
}

export interface CasFileFacts {
  fileHash: string;
  language: string;
  lineCount: number;
  outlineText: string;
  symbols: CasSymbol[];
  imports: CasImport[];
  extendsList: CasExtends[];
  calls: CasCall[];
}

// ─── Layer B: MVCC Snapshot Records ─────────────────────────────────

export interface TxRecord {
  txId: number;
  parentTx: number | null;
  gitHead: string | null;
  kind: TxKind;
  summary: string;
  createdAt: string;
}

export interface TxFile {
  path: string;
  fileHash: string;
  language: string;
  mtimeMs: number;
  size: number;
  lineCount: number;
  pagerank: number;
  churnCount: number;
  lastChanged: string | null;
  xmin: number;
  xmax: number | null;
}

export interface TxSymbol {
  id: string;
  path: string;
  name: string;
  leafName: string;
  kind: SymbolKind;
  lineStart: number;
  lineEnd: number;
  signature: string;
  doc: string;
  bodyHash: string;
  exported: boolean;
  pagerank: number;
  xmin: number;
  xmax: number | null;
}

export interface TxEdge {
  id: string;
  type: EdgeType;
  fromId: string;
  toId: string;
  fromPath: string;
  toPath: string;
  confidence: EdgeConfidence;
  data: Record<string, unknown> | null;
  xmin: number;
  xmax: number | null;
}

// ─── Content-Addressed Memory Notes ─────────────────────────────────

export interface MemoryNote {
  noteId: string;
  targetId: string;
  targetPath: string;
  targetBodyHash: string | null;
  targetFileHash: string | null;
  content: string;
  status: NoteStatus;
  createdTx: number;
  author: string;
  createdAt: string;
}

export interface ResolvedNote extends MemoryNote {
  freshness: "fresh" | "stale" | "deleted";
  staleSinceTx?: number;
}

// ─── Sessions & Read Ledger ─────────────────────────────────────────

export interface SessionRecord {
  sessionId: string;
  lastSeenTx: number;
  contextEpoch: string;
  active: boolean;
  updatedAt: string;
}

export interface ReadLedgerEntry {
  sessionId: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  txId: number;
  bodyHash: string;
  readAt: string;
}

// ─── MVCC Structural Deltas ─────────────────────────────────────────

export interface FileDelta {
  path: string;
  status: "added" | "modified" | "deleted";
  oldHash?: string;
  newHash?: string;
}

export interface SymbolDelta {
  id: string;
  path: string;
  name: string;
  kind: SymbolKind;
  status: "added" | "modified" | "moved" | "deleted";
  oldSpan?: [number, number];
  newSpan?: [number, number];
  oldBodyHash?: string;
  newBodyHash?: string;
  /** Optional bounded numbered source lines for small modified/added symbols when snapshot-verified. */
  bodyPreview?: string;
}

export interface NoteDelta {
  noteId: string;
  targetId: string;
  targetPath: string;
  content: string;
  status: "staled" | "restored";
  atTx: number;
}

export interface TxDiff {
  sinceTx: number;
  toTx: number;
  files: FileDelta[];
  symbols: SymbolDelta[];
  notes: NoteDelta[];
  summary: {
    filesChanged: number;
    added: number;
    modified: number;
    moved: number;
    deleted: number;
  };
}

export interface GcResult {
  horizonTx: number;
  activeSessionFloorTx: number | null;
  prunedFiles: number;
  prunedSymbols: number;
  prunedEdges: number;
  prunedCasFiles: number;
  prunedCacheEntries: number;
}

// ─── Context Manager & External Observation Archive (v2.5) ──────────

export const OBS_ID_PLACEHOLDER = "{{OBS_ID}}";

export type ObservationKind = "test_run" | "build" | "command" | "diff" | "note" | "generic";

export interface FailureGroup {
  location: string;
  count: number;
  category: string;
  sample: string;
  line?: number;
}

export interface CompressedObservationSummary {
  kind: ObservationKind;
  command?: string;
  framework?: string;
  status: "passed" | "failed" | "error" | "ok" | "unknown";
  passed?: number;
  failed?: number;
  skipped?: number;
  errors?: number;
  exitCode?: number;
  failureGroups: FailureGroup[];
  archiveRef: string;
  truncated?: boolean;
}

export interface ObservationRecord {
  obsId: string;
  sessionId: string;
  seq: number;
  txId: number;
  kind: ObservationKind;
  command: string | null;
  rawText: string;
  rawBytes: number;
  summaryText: string;
  summaryJson: CompressedObservationSummary;
  summaryBytes: number;
  createdAt: string;
}

export type ObservationMeta = Omit<ObservationRecord, "rawText">;

export interface ObservationSlice {
  obsId: string;
  sessionId: string;
  kind: ObservationKind;
  command: string | null;
  txId: number;
  rawBytes: number;
  summaryBytes: number;
  totalLines: number;
  lineStart: number;
  lineEnd: number;
  text: string;
  hasMore: boolean;
}

export type ContextEntryKind = "decision" | "constraint" | "subtask" | "rejected";
export type ContextEntryStatus = "active" | "done" | "superseded";

export interface ContextEntryRecord {
  entryId: number;
  sessionId: string;
  kind: ContextEntryKind;
  content: string;
  status: ContextEntryStatus;
  createdTurn: number;
  updatedTurn: number;
  createdTx: number;
  createdAt: string;
}

export type WorkingSetState = "active" | "evicted";

export interface WorkingSetItem {
  sessionId: string;
  target: string;
  path: string;
  symbolId: string | null;
  lineStart: number;
  lineEnd: number;
  contentHash: string;
  pinned: boolean;
  state: WorkingSetState;
  addedTurn: number;
  lastUsedTurn: number;
  evictedTurn: number | null;
  evictedTx: number | null;
  addedTx: number;
  updatedAt: string;
}

export interface ContextStateRecord {
  sessionId: string;
  taskPrompt: string;
  systemRules: string;
  atlasSnapshot: string;
  checkpointText: string;
  checkpointTurn: number;
  checkpointTx: number;
  turnCount: number;
  l1Budget: number;
  l2Budget: number;
  l3Budget: number;
  updatedAt: string;
}

export interface ProxyRewriteRecord {
  sessionId: string;
  rewriteKey: string;
  /** `null` records an explicit identity pass-through so historical messages are never mutated later. */
  rewrittenText: string | null;
  obsId: string | null;
  rawBytes: number;
  rewrittenBytes: number;
  createdAt: string;
}


