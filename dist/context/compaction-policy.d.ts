/**
 * Cache-aware economic compaction policy (zero LLM calls).
 *
 * Models the exact trade-off between continuing to read an append-only cached
 * prompt prefix versus paying a one-time cache write to compact into a smaller
 * checkpoint:
 *
 *   Keep cost (next K turns):    K * N * r_read
 *   Compact cost (next K turns): C * r_write + (K - 1) * C * r_read
 *
 * Compaction breaks even only when:
 *
 *   N >= C * (1 + (r_write - r_read) / (K * r_read))
 *
 * With Anthropic 5m caching (r_write = 1.25, r_read = 0.10) and K = 8 turns,
 * a 10K-token checkpoint requires N >= ~24.4K tokens before compacting saves money.
 * Compacting below that threshold *increases* total spend.
 *
 * Invariant (v2.6.1): every compaction except `hard_limit` requires
 * `N >= floorTokens` and `compactCost < keepCost` over the effective horizon
 * `min(horizonTurns, remainingTurns)`. `hard_limit` is a capacity guard, not an
 * economic decision.
 */
export type CachePricingPreset = "anthropic_5m" | "anthropic_1h" | "openai";
export interface CachePricingModel {
    cacheReadRatio: number;
    cacheWriteRatio: number;
    uncachedRatio: number;
}
export declare const CACHE_PRICING_PRESETS: Record<CachePricingPreset, CachePricingModel>;
export interface CompactionPolicyConfig {
    pricing?: CachePricingPreset | CachePricingModel;
    /** Expected remaining turns in the current task/epoch (K). Default: 8. */
    horizonTurns?: number;
    /** Minimum turns elapsed in current epoch before economic compaction. Default: 5. */
    minEpochTurns?: number;
    /** Maximum turns in one epoch before turn-limit compaction (only if grown, above floor, and cheaper than staying cached). Default: 24. */
    maxEpochTurns?: number;
    /** Floor token count below which economic compaction will not trigger. Default: 24000. */
    floorTokens?: number;
    /** Hard token limit overriding minEpochTurns. Default: 48000. */
    hardTokenLimit?: number;
    /** Minimum projected fractional savings required to compact (e.g. 0.15 = 15%). Default: 0.15. */
    minSavingsRatio?: number;
}
export interface CompactionEvalInput {
    currentTokens: number;
    estimatedCompactedTokens: number;
    epochTurns: number;
    /** Optional known remaining turns; effective horizon is min(horizonTurns, max(1, remainingTurns)). */
    remainingTurns?: number;
}
export type CompactionReason = "hard_limit" | "economic_breakeven" | "turn_limit" | "min_epoch_age" | "stay_cached";
export interface CompactionDecision {
    shouldCompact: boolean;
    reason: CompactionReason;
    breakEvenTokens: number;
    projectedSavingsRatio: number;
    keepCostUnits: number;
    compactCostUnits: number;
}
/** Deterministic UTF-8 byte-to-token estimate for code/JSON prompts (~3.8 B/token). */
export declare function estimateTokens(text: string): number;
export declare function evaluateCompaction(input: CompactionEvalInput, config?: CompactionPolicyConfig): CompactionDecision;
