/**
 * Core types for Codemesh v2 — CAS + MVCC Codebase Navigation Memory Engine.
 *
 * Layer A (CAS): Immutable structural facts keyed by content SHA-256 (`fileHash`).
 * Layer B (MVCC): Transactional workspace snapshots versioned with `(xmin, xmax)`.
 */
// ─── Context Manager & External Observation Archive (v2.5) ──────────
export const OBS_ID_PLACEHOLDER = "{{OBS_ID}}";
//# sourceMappingURL=types.js.map