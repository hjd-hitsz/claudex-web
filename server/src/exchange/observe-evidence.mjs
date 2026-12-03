export function observeEvidence(get, put, exchange, phase, receipt, version) {
  const current = get("evidence_case", exchange.evidenceId);
  if (!current || current.closed) return;
  const conclusion =
    phase === "delivered"
      ? "verified"
      : phase === "failed" || receipt?.safeToRetry
        ? "refuted"
        : receipt?.evidence
          ? "partial"
          : current.phase;
  const next = { ...current, phase: conclusion, evidenceVersion: version };
  if (["verified", "refuted"].includes(conclusion))
    next.closed = {
      at: new Date().toISOString(),
      finalPhase: conclusion,
      evidenceVersion: version,
    };
  put("evidence_case", next);
}
