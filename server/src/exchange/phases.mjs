// Full target lifecycles, independent of which phases legacy snapshots can prove.
export const targetFactPhases = {
  delivery: [
    "pending",
    "waiting",
    "submitting",
    "reconcile_pending",
    "delivered",
    "failed",
    "closed_unresolved",
  ],
  execution_work: [
    "accepted",
    "starting",
    "running",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
    "closed_unresolved",
  ],
  interaction: [
    "none",
    "waiting_peer",
    "waiting_input",
    "waiting_approval",
    "decision_persisted",
    "response_submitting",
    "resolved",
    "cancelled",
  ],
  evidence_case: ["pending", "partial", "verified", "refuted", "conflict"],
};

// Compatibility vocabulary of the first shadow schema, not target conclusions.
// See docs/architecture/exchange.md for the evidence required before conversion.
export const legacyShadowPhases = {
  interaction: ["answered"],
  evidence_case: ["not_required", "open", "resolved", "closed_unresolved"],
};

// Only these Interaction/EvidenceCase values are emitted by legacy-projector.
export const shadowProjectionPhases = {
  interaction: ["none", "waiting_peer", "waiting_input", "waiting_approval"],
  evidence_case: ["not_required", "open"],
};

// The shadow store accepts the complete target and the existing shadow records.
export const factPhases = {
  ...targetFactPhases,
  interaction: [
    ...targetFactPhases.interaction,
    ...legacyShadowPhases.interaction,
  ],
  evidence_case: [
    ...targetFactPhases.evidence_case,
    ...legacyShadowPhases.evidence_case,
  ],
};
