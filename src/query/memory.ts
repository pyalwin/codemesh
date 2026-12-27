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

export function pinMemoryNote(store: CodeMeshStore, sync: SyncEngine, input: PinNoteInput): PinNoteOutput {
  const txId = sync.ensureSynced();
  const raw = input.target.trim();
  const clean = raw.replace(/^(\.\/)+/, "");

  // 1. Exact symbol ID
  if (raw.startsWith("symbol:")) {
    const sym = store.getSymbolById(raw, txId);
    if (!sym) return { txId, status: "not_found" };
    const file = store.getFile(sym.path, txId);
    const note = store.pinNote({
      targetId: sym.id,
      targetPath: sym.path,
      targetBodyHash: sym.bodyHash,
      targetFileHash: file?.fileHash ?? null,
      content: input.note,
      status: input.status,
      createdTx: txId,
      author: input.author,
    });
    return { txId, status: "pinned", note, targetName: `${sym.path}:${sym.name}` };
  }

  // 2. Exact file path or `file:` ID
  const filePath = raw.startsWith("file:") ? raw.slice(5) : clean;
  const file = store.getFile(filePath, txId);
  if (file) {
    const note = store.pinNote({
      targetId: `file:${file.path}`,
      targetPath: file.path,
      targetBodyHash: null,
      targetFileHash: file.fileHash,
      content: input.note,
      status: input.status,
      createdTx: txId,
      author: input.author,
    });
    return { txId, status: "pinned", note, targetName: file.path };
  }

  // 3. `path:Symbol` shorthand or unique symbol name
  let matches = (() => {
    const colon = clean.indexOf(":");
    if (colon > 0) {
      const p = clean.slice(0, colon);
      const name = clean.slice(colon + 1);
      const exact = store.getSymbols({ asOfTx: txId, path: p, name });
      return exact.length > 0 ? exact : store.getSymbols({ asOfTx: txId, path: p, leafName: name });
    }
    const exact = store.getSymbols({ asOfTx: txId, name: raw });
    return exact.length > 0 ? exact : store.getSymbols({ asOfTx: txId, leafName: raw });
  })();

  if (matches.length === 0) return { txId, status: "not_found" };
  if (matches.length > 1) {
    return { txId, status: "ambiguous", candidates: matches.slice(0, 10).map((m) => m.id) };
  }

  const sym = matches[0];
  const symFile = store.getFile(sym.path, txId);
  const note = store.pinNote({
    targetId: sym.id,
    targetPath: sym.path,
    targetBodyHash: sym.bodyHash,
    targetFileHash: symFile?.fileHash ?? null,
    content: input.note,
    status: input.status,
    createdTx: txId,
    author: input.author,
  });
  return { txId, status: "pinned", note, targetName: `${sym.path}:${sym.name}` };
}

export interface ListNotesInput {
  target?: string;
  path?: string;
  asOfTx?: number;
}

export interface ListNotesOutput {
  txId: number;
  notes: ResolvedNote[];
}

export function listMemoryNotes(store: CodeMeshStore, sync: SyncEngine, input: ListNotesInput = {}): ListNotesOutput {
  const txId = input.asOfTx !== undefined ? input.asOfTx : sync.ensureSynced();
  const targetId = input.target?.startsWith("symbol:") || input.target?.startsWith("file:") ? input.target : undefined;
  const pathPrefix = input.path ?? (input.target && !targetId ? input.target.replace(/^(\.\/)+/, "") : undefined);
  return {
    txId,
    notes: store.listResolvedNotes({ targetId, pathPrefix, asOfTx: txId }),
  };
}
