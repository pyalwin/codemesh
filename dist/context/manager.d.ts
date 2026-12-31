/**
 * Three-layer, prefix-cache-safe Context Manager (v2.5).
 *
 * Keeps cumulative LLM context bounded without sacrificing exact source fidelity
 * or busting prompt-prefix caching:
 *   - Layer 1 (Frozen, ~4K default): verbatim task prompt + rules + initial repo atlas.
 *   - Layer 2 (Checkpointed, ~4K default): consolidated decisions, constraints,
 *     progress, rejected approaches, evicted source pointers, and obs index — updated
 *     only at checkpoint boundaries so `sha256(L1 + L2)` stays byte-identical between turns.
 *   - Layer 3 (Active window, ~24K default): uncheckpointed deltas, live MVCC `tx diff`,
 *     compressed recent observations (`obs-XXXX`), and verbatim numbered source lines for
 *     active `working_set` items (auto-evicting non-pinned LRU overflow).
 *
 * Zero LLM calls: 100% deterministic compression and reconstruction.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { ContextEntryKind, ContextEntryRecord, ContextEntryStatus, ContextStateRecord, ObservationKind, ObservationMeta, ObservationRecord, ObservationSlice, WorkingSetItem } from "../engine/types.js";
export declare const DEFAULT_L1_BUDGET = 4096;
export declare const DEFAULT_L2_BUDGET = 4096;
export declare const DEFAULT_L3_BUDGET = 24576;
export declare const DEFAULT_CHECKPOINT_INTERVAL = 6;
export interface ContextInitOptions {
    taskPrompt: string;
    systemRules?: string;
    atlasSnapshot?: string;
    l1Budget?: number;
    l2Budget?: number;
    l3Budget?: number;
    force?: boolean;
}
export interface ContextBuildOptions {
    advanceTurn?: boolean;
    forceCheckpoint?: boolean;
    checkpointInterval?: number;
    maxSummaryBytes?: number;
}
export interface CheckpointResult {
    checkpointed: boolean;
    checkpointTurn: number;
    checkpointTx: number;
    checkpointText: string;
    bytes: number;
}
export interface RecordObservationInput {
    kind?: ObservationKind;
    command?: string;
    rawText: string;
    exitCode?: number;
    maxSummaryBytes?: number;
}
export interface EvictedPointerInfo {
    target: string;
    path: string;
    lineStart: number;
    lineEnd: number;
    contentHash: string;
    stale: boolean;
    deleted: boolean;
    currentHash?: string;
}
export interface BuiltContext {
    sessionId: string;
    txId: number;
    turnCount: number;
    checkpointTurn: number;
    checkpointTx: number;
    checkpointedThisBuild: boolean;
    prefixHash: string;
    layer1: string;
    layer2: string;
    layer3: string;
    fullText: string;
    stats: {
        l1Bytes: number;
        l1Budget: number;
        l2Bytes: number;
        l2Budget: number;
        l3Bytes: number;
        l3Budget: number;
        totalBytes: number;
        totalBudget: number;
        activeWorkingSet: string[];
        autoEvicted: string[];
        staleEvicted: string[];
        recentObservations: string[];
    };
}
export declare class ContextManager {
    private readonly filesystemOnly;
    readonly sessionId: string;
    private readonly store;
    private readonly sync;
    private readonly projectRoot;
    constructor(store: CodeMeshStore, sync: SyncEngine, projectRoot: string, sessionId: string, filesystemOnly?: boolean);
    private requireState;
    getState(): ContextStateRecord | null;
    init(opts: ContextInitOptions): ContextStateRecord;
    addEntry(kind: ContextEntryKind, content: string): ContextEntryRecord;
    completeEntry(entryId: number, status?: ContextEntryStatus): ContextEntryRecord;
    recordObservation(input: RecordObservationInput): ObservationRecord;
    getObservation(obsId: string, opts?: {
        lineStart?: number;
        maxLines?: number;
        grep?: string;
    }): ObservationSlice | null;
    listObservations(limit?: number): ObservationMeta[];
    focus(target: string, opts?: {
        pinned?: boolean;
    }): WorkingSetItem;
    evict(target: string): boolean;
    private checkItemFreshness;
    checkpoint(opts?: {
        force?: boolean;
        interval?: number;
    }): CheckpointResult;
    /**
     * Read-only token estimate of a compacted checkpoint plus harness overhead.
     * Never increments turns, checkpoints, evicts working_set items, or syncs.
     */
    estimateCompactedTokens(opts?: {
        baseOverheadTokens?: number;
    }): number;
    build(opts?: ContextBuildOptions): BuiltContext;
}
