/**
 * Ultra-compact, deterministic plain-text formatters for LLM coding agents.
 *
 * ~3x denser than pretty-printed JSON envelopes while preserving every exact
 * `file:Lstart-Lend` coordinate, MVCC `[tx:N]` stamp, confidence tag, and hard
 * UTF-8 `maxBytes` budget.
 */
import type { TxDiff } from "../engine/types.js";
import type { AtlasOutput } from "../query/atlas.js";
import type { GraphOutput } from "../query/graph.js";
import { type InvestigateOutput } from "../query/investigate.js";
import type { LocateOutput } from "../query/locate.js";
import type { ListNotesOutput, PinNoteOutput } from "../query/memory.js";
import type { OutlineOutput } from "../query/outline.js";
import type { ReadOutput, RecordReadOutput } from "../query/read.js";
import type { TxStatusOutput } from "../query/tx.js";
export declare function formatAtlas(out: AtlasOutput, maxBytes?: number): string;
export declare function formatLocate(out: LocateOutput, maxBytes?: number): string;
export declare function formatOutline(out: OutlineOutput, maxBytes?: number): string;
export declare function formatGraph(out: GraphOutput, maxBytes?: number): string;
export declare function formatInvestigate(out: InvestigateOutput, budget?: number): string;
export declare function formatRead(out: ReadOutput, maxBytes?: number): string;
export declare function formatRecordRead(out: RecordReadOutput): string;
export declare function formatTxStatus(out: TxStatusOutput, maxBytes?: number): string;
export declare function formatTxDiff(diff: TxDiff, maxBytes?: number): string;
export declare function formatPinResult(out: PinNoteOutput): string;
export declare function formatNotesList(out: ListNotesOutput, maxBytes?: number): string;
