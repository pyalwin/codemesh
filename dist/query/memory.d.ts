/**
 * `codemesh_memory` — Content-addressed agent invariants pinned to `(target, bodyHash)`.
 *
 * Notes never cascade-delete when a file is edited or re-indexed:
 * - If a symbol only shifts line numbers (`bodyHash` unchanged), the note stays `fresh`.
 * - If a symbol's body changes, the note stays visible marked `stale (since tx:N)`.
 * - If the edit is reverted, the note automatically returns to `fresh`.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { MemoryNote, NoteStatus, ResolvedNote } from "../engine/types.js";
export interface PinNoteInput {
    target: string;
    note: string;
    status?: NoteStatus;
    author?: string;
}
export interface PinNoteOutput {
    txId: number;
    status: "pinned" | "not_found" | "ambiguous";
    note?: MemoryNote;
    targetName?: string;
    candidates?: string[];
}
export declare function pinMemoryNote(store: CodeMeshStore, sync: SyncEngine, input: PinNoteInput): PinNoteOutput;
export interface ListNotesInput {
    target?: string;
    path?: string;
    asOfTx?: number;
}
export interface ListNotesOutput {
    txId: number;
    notes: ResolvedNote[];
}
export declare function listMemoryNotes(store: CodeMeshStore, sync: SyncEngine, input?: ListNotesInput): ListNotesOutput;
