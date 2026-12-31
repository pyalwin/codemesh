/**
 * CodeMeshEngine — Embeddable MVCC + CAS Codebase Navigation Memory Engine.
 *
 * Clean core facade consumed identically by MCP server, CLI, tests, and any
 * future coding-agent harness or daemon.
 */
import { CodeMeshStore } from "./mvcc.js";
import { SyncEngine, type SyncOptions, type SyncResult } from "./sync.js";
import type { GcResult, ObservationMeta, ObservationRecord, ObservationSlice, ReadLedgerEntry, SessionRecord, TxDiff } from "./types.js";
import { ContextManager, type CompactionDecision, type CompactionEvalInput, type CompactionPolicyConfig, type RecordObservationInput, type SelectContextInput, type SelectContextOutput } from "../context/index.js";
import { type AtlasInput, type AtlasOutput } from "../query/atlas.js";
import { type LocateInput, type LocateOutput } from "../query/locate.js";
import { type OutlineInput, type OutlineOutput } from "../query/outline.js";
import { type GraphInput, type GraphOutput } from "../query/graph.js";
import { type InvestigateInput, type InvestigateOutput } from "../query/investigate.js";
import { type ReadInput, type ReadOutput, type RecordReadInput, type RecordReadOutput } from "../query/read.js";
import { type TxDiffInput, type TxStatusOutput } from "../query/tx.js";
import { type ListNotesInput, type ListNotesOutput, type PinNoteInput, type PinNoteOutput } from "../query/memory.js";
export interface EngineOptions {
    projectRoot: string;
    /** Override SQLite path (defaults to `<projectRoot>/.codemesh/codemesh.db`, or `:memory:`). */
    dbPath?: string;
}
export declare class CodeMeshEngine {
    readonly projectRoot: string;
    readonly dbPath: string;
    readonly store: CodeMeshStore;
    readonly syncEngine: SyncEngine;
    constructor(options: EngineOptions);
    close(): void;
    sync(options?: SyncOptions): SyncResult;
    gc(keepLastTx?: number): GcResult;
    atlas(input?: AtlasInput): AtlasOutput;
    locate(input: LocateInput): LocateOutput;
    outline(input: OutlineInput): OutlineOutput;
    graph(input: GraphInput): GraphOutput;
    investigate(input: InvestigateInput): InvestigateOutput;
    read(input: ReadInput): ReadOutput;
    recordExternalRead(input: RecordReadInput): RecordReadOutput;
    txStatus(sessionId?: string): TxStatusOutput;
    txDiff(input: TxDiffInput): TxDiff;
    pin(input: PinNoteInput): PinNoteOutput;
    notes(input?: ListNotesInput): ListNotesOutput;
    touchSession(sessionId: string, lastSeenTx?: number, contextEpoch?: string): SessionRecord;
    closeSession(sessionId: string): void;
    recordRead(entry: Omit<ReadLedgerEntry, "readAt">): void;
    getReadLedger(sessionId: string): ReadLedgerEntry[];
    clearReadLedger(sessionId: string, path?: string): void;
    context(sessionId: string): ContextManager;
    recordObservation(sessionId: string, input: RecordObservationInput): ObservationRecord;
    getObservation(sessionId: string, obsId: string, opts?: {
        lineStart?: number;
        maxLines?: number;
        grep?: string;
    }): ObservationSlice | null;
    listObservations(sessionId: string, limit?: number): ObservationMeta[];
    selectContext(input: SelectContextInput): SelectContextOutput;
    evaluateCompaction(input: CompactionEvalInput, config?: CompactionPolicyConfig): CompactionDecision;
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
