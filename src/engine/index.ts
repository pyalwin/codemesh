/**
 * CodeMeshEngine — Embeddable MVCC + CAS Codebase Navigation Memory Engine.
 *
 * Clean core facade consumed identically by MCP server, CLI, tests, and any
 * future coding-agent harness or daemon.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { CodeMeshStore } from "./mvcc.js";
import { SyncEngine, type SyncOptions, type SyncResult } from "./sync.js";
import type {
  GcResult,
  ObservationMeta,
  ObservationRecord,
  ObservationSlice,
  ReadLedgerEntry,
  SessionRecord,
  TxDiff,
} from "./types.js";
import {
  ContextManager,
  evaluateCompaction,
  selectContext,
  type CompactionDecision,
  type CompactionEvalInput,
  type CompactionPolicyConfig,
  type RecordObservationInput,
  type SelectContextInput,
  type SelectContextOutput,
} from "../context/index.js";
import { queryAtlas, type AtlasInput, type AtlasOutput } from "../query/atlas.js";
import { queryLocate, type LocateInput, type LocateOutput } from "../query/locate.js";
import { queryOutline, type OutlineInput, type OutlineOutput } from "../query/outline.js";
import { queryGraph, type GraphInput, type GraphOutput } from "../query/graph.js";
import { queryInvestigate, type InvestigateInput, type InvestigateOutput } from "../query/investigate.js";
import {
  queryRead,
  recordExternalRead,
  type ReadInput,
  type ReadOutput,
  type RecordReadInput,
  type RecordReadOutput,
} from "../query/read.js";
import { queryTxDiff, queryTxStatus, type TxDiffInput, type TxStatusOutput } from "../query/tx.js";
import {
  listMemoryNotes,
  pinMemoryNote,
  type ListNotesInput,
  type ListNotesOutput,
  type PinNoteInput,
  type PinNoteOutput,
} from "../query/memory.js";

export interface EngineOptions {
  projectRoot: string;
  /** Override SQLite path (defaults to `<projectRoot>/.codemesh/codemesh.db`, or `:memory:`). */
  dbPath?: string;
}

export class CodeMeshEngine {
  readonly projectRoot: string;
  readonly dbPath: string;
  readonly store: CodeMeshStore;
  readonly syncEngine: SyncEngine;

  constructor(options: EngineOptions) {
    this.projectRoot = options.projectRoot;
    this.dbPath = options.dbPath ?? join(options.projectRoot, ".codemesh", "codemesh.db");
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.store = new CodeMeshStore(this.dbPath);
    this.syncEngine = new SyncEngine(this.store, this.projectRoot);
  }

  close(): void {
    this.store.close();
  }

  // ─── Write / Lifecycle ────────────────────────────────────────────

  sync(options?: SyncOptions): SyncResult {
    return this.syncEngine.sync(options);
  }

  gc(keepLastTx = 100): GcResult {
    return this.store.gc(keepLastTx);
  }

  // ─── Navigation & Source-Backed Investigation Primitives ──────────

  atlas(input?: AtlasInput): AtlasOutput {
    return queryAtlas(this.store, this.syncEngine, input);
  }

  locate(input: LocateInput): LocateOutput {
    return queryLocate(this.store, this.syncEngine, this.projectRoot, input);
  }

  outline(input: OutlineInput): OutlineOutput {
    return queryOutline(this.store, this.syncEngine, input);
  }

  graph(input: GraphInput): GraphOutput {
    return queryGraph(this.store, this.syncEngine, input);
  }

  investigate(input: InvestigateInput): InvestigateOutput {
    return queryInvestigate(this.store, this.syncEngine, this.projectRoot, input);
  }

  read(input: ReadInput): ReadOutput {
    return queryRead(this.store, this.syncEngine, this.projectRoot, input);
  }

  recordExternalRead(input: RecordReadInput): RecordReadOutput {
    return recordExternalRead(this.store, this.syncEngine, input);
  }

  txStatus(sessionId?: string): TxStatusOutput {
    return queryTxStatus(this.store, this.syncEngine, sessionId);
  }

  txDiff(input: TxDiffInput): TxDiff {
    return queryTxDiff(this.store, this.syncEngine, this.projectRoot, input);
  }

  pin(input: PinNoteInput): PinNoteOutput {
    return pinMemoryNote(this.store, this.syncEngine, input);
  }

  notes(input?: ListNotesInput): ListNotesOutput {
    return listMemoryNotes(this.store, this.syncEngine, input);
  }

  // ─── Harness Seam: Sessions & Read Ledger ─────────────────────────

  touchSession(sessionId: string, lastSeenTx?: number, contextEpoch?: string): SessionRecord {
    const tx = lastSeenTx ?? this.store.getHeadTx();
    return this.store.touchSession(sessionId, tx, contextEpoch);
  }

  closeSession(sessionId: string): void {
    this.store.closeSession(sessionId);
  }

  recordRead(entry: Omit<ReadLedgerEntry, "readAt">): void {
    this.store.recordRead(entry);
  }

  getReadLedger(sessionId: string): ReadLedgerEntry[] {
    return this.store.getReadLedger(sessionId);
  }

  clearReadLedger(sessionId: string, path?: string): void {
    this.store.clearReadLedger(sessionId, path);
  }

  // ─── Context Manager & External Observation Archive (v2.5) ────────

  context(sessionId: string): ContextManager {
    return new ContextManager(this.store, this.syncEngine, this.projectRoot, sessionId);
  }

  recordObservation(sessionId: string, input: RecordObservationInput): ObservationRecord {
    return this.context(sessionId).recordObservation(input);
  }

  getObservation(
    sessionId: string,
    obsId: string,
    opts?: { lineStart?: number; maxLines?: number; grep?: string },
  ): ObservationSlice | null {
    return this.context(sessionId).getObservation(obsId, opts);
  }

  listObservations(sessionId: string, limit = 50): ObservationMeta[] {
    return this.context(sessionId).listObservations(limit);
  }

  selectContext(input: SelectContextInput): SelectContextOutput {
    return selectContext(this.store, this.syncEngine, this.projectRoot, input);
  }

  evaluateCompaction(input: CompactionEvalInput, config?: CompactionPolicyConfig): CompactionDecision {
    return evaluateCompaction(input, config);
  }
}

export * from "./types.js";
export * from "../context/index.js";
export type { SyncOptions, SyncResult } from "./sync.js";
export type { AtlasInput, AtlasOutput } from "../query/atlas.js";
export type { LocateInput, LocateOutput } from "../query/locate.js";
export type { OutlineInput, OutlineOutput } from "../query/outline.js";
export type { GraphInput, GraphOutput } from "../query/graph.js";
export type { InvestigateInput, InvestigateIntent, InvestigateOutput } from "../query/investigate.js";
export type { ReadInput, ReadOutput, RecordReadInput, RecordReadOutput } from "../query/read.js";
export type { TxDiffInput, TxStatusOutput } from "../query/tx.js";
export type { ListNotesInput, ListNotesOutput, PinNoteInput, PinNoteOutput } from "../query/memory.js";
