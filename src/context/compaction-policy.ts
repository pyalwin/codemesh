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

export const CACHE_PRICING_PRESETS: Record<CachePricingPreset, CachePricingModel> = {
  anthropic_5m: { cacheReadRatio: 0.1, cacheWriteRatio: 1.25, uncachedRatio: 1.0 },
  anthropic_1h: { cacheReadRatio: 0.1, cacheWriteRatio: 2.0, uncachedRatio: 1.0 },
  openai: { cacheReadRatio: 0.1, cacheWriteRatio: 1.0, uncachedRatio: 1.0 },
};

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

export type CompactionReason =
  | "hard_limit"
  | "economic_breakeven"
  | "turn_limit"
  | "min_epoch_age"
  | "stay_cached";

export interface CompactionDecision {
  shouldCompact: boolean;
  reason: CompactionReason;
  breakEvenTokens: number;
  projectedSavingsRatio: number;
  keepCostUnits: number;
  compactCostUnits: number;
}

/** Deterministic UTF-8 byte-to-token estimate for code/JSON prompts (~3.8 B/token). */
export function estimateTokens(text: string): number {
  const bytes = Buffer.byteLength(text, "utf-8");
  return bytes === 0 ? 0 : Math.ceil(bytes / 3.8);
}

function resolvePricing(pricing?: CachePricingPreset | CachePricingModel): CachePricingModel {
  if (!pricing) return CACHE_PRICING_PRESETS.anthropic_5m;
  if (typeof pricing === "string") {
    return CACHE_PRICING_PRESETS[pricing] ?? CACHE_PRICING_PRESETS.anthropic_5m;
  }
  return pricing;
}

export function evaluateCompaction(
  input: CompactionEvalInput,
  config: CompactionPolicyConfig = {},
): CompactionDecision {
  const model = resolvePricing(config.pricing);
  const K = Math.max(1, config.horizonTurns ?? 8);
  const Keff =
    input.remainingTurns !== undefined ? Math.min(K, Math.max(1, input.remainingTurns)) : K;
  const minEpochTurns = Math.max(1, config.minEpochTurns ?? 5);
  const maxEpochTurns = Math.max(minEpochTurns, config.maxEpochTurns ?? 24);
  const floorTokens = Math.max(0, config.floorTokens ?? 24000);
  const hardTokenLimit = Math.max(floorTokens, config.hardTokenLimit ?? 48000);
  const minSavingsRatio = config.minSavingsRatio ?? 0.15;

  const N = Math.max(0, input.currentTokens);
  const C = Math.max(0, input.estimatedCompactedTokens);
  const rRead = model.cacheReadRatio;
  const rWrite = model.cacheWriteRatio;

  const keepCostUnits = Keff * N * rRead;
  const compactCostUnits = C * rWrite + (Keff - 1) * C * rRead;
  const breakEvenTokens =
    C === 0 || rRead <= 0 ? 0 : Math.ceil(C * (1 + (rWrite - rRead) / (Keff * rRead)));
  const projectedSavingsRatio =
    keepCostUnits > 0 ? (keepCostUnits - compactCostUnits) / keepCostUnits : 0;

  let shouldCompact = false;
  let reason: CompactionReason = "stay_cached";

  if (N >= hardTokenLimit) {
    shouldCompact = true;
    reason = "hard_limit";
  } else if (input.epochTurns < minEpochTurns) {
    shouldCompact = false;
    reason = "min_epoch_age";
  } else if (C >= N) {
    shouldCompact = false;
    reason = "stay_cached";
  } else if (N >= Math.max(floorTokens, breakEvenTokens) && projectedSavingsRatio >= minSavingsRatio) {
    shouldCompact = true;
    reason = "economic_breakeven";
  } else if (
    input.epochTurns >= maxEpochTurns &&
    C > 0 &&
    N > C * 1.4 &&
    N >= floorTokens &&
    compactCostUnits < keepCostUnits
  ) {
    // Long epoch: compact even if projected savings are below minSavingsRatio, but never below the
    // floor and never when compaction is more expensive than staying cached over the effective horizon.
    shouldCompact = true;
    reason = "turn_limit";
  }

  return {
    shouldCompact,
    reason,
    breakEvenTokens,
    projectedSavingsRatio: Number(projectedSavingsRatio.toFixed(4)),
    keepCostUnits: Number(keepCostUnits.toFixed(2)),
    compactCostUnits: Number(compactCostUnits.toFixed(2)),
  };
}
