/**
 * Codemesh v2.5 Context Management & External Observation Archive barrel.
 */

export {
  compressObservation,
  type CompressInput,
  type CompressResult,
} from "./compressor.js";

export {
  ContextManager,
  DEFAULT_CHECKPOINT_INTERVAL,
  DEFAULT_L1_BUDGET,
  DEFAULT_L2_BUDGET,
  DEFAULT_L3_BUDGET,
  type BuiltContext,
  type CheckpointResult,
  type ContextBuildOptions,
  type ContextInitOptions,
  type EvictedPointerInfo,
  type RecordObservationInput,
} from "./manager.js";

export {
  CACHE_PRICING_PRESETS,
  estimateTokens,
  evaluateCompaction,
  type CachePricingModel,
  type CachePricingPreset,
  type CompactionDecision,
  type CompactionEvalInput,
  type CompactionPolicyConfig,
  type CompactionReason,
} from "./compaction-policy.js";

export {
  extractTaskSignals,
  formatSelectedContext,
  linkFailureContext,
  selectContext,
  type SelectContextInput,
  type SelectContextOutput,
  type SelectedSymbolEntry,
  type TaskSignals,
  type TestAnchor,
} from "./selector.js";

export { OBS_ID_PLACEHOLDER } from "../engine/types.js";
