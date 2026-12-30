/**
 * Deterministic multi-framework observation compressor (zero LLM calls).
 *
 * Compresses bulky command/test/build/diff outputs into bounded structured
 * summaries (~1-2 KB max) while keeping the complete raw text archived in
 * SQLite under an `obs-XXXX` handle for exact on-demand retrieval.
 */
import { type CompressedObservationSummary, type ObservationKind } from "../engine/types.js";
export interface CompressInput {
    rawText: string;
    kind?: ObservationKind;
    command?: string;
    exitCode?: number;
    maxSummaryBytes?: number;
}
export interface CompressResult {
    kind: ObservationKind;
    summaryText: string;
    summaryJson: CompressedObservationSummary;
}
export declare function compressObservation(input: CompressInput): CompressResult;
