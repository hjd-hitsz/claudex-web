export function observeEvidence(cases, exchange, phase, receipt) {
  if (!exchange.evidenceId) return;
  cases.observe(exchange.evidenceId, {
    verdict: receipt?.conflict
      ? "conflict"
      : phase === "delivered"
        ? "verified"
        : phase === "failed" || receipt?.safeToRetry
          ? "refuted"
          : receipt?.evidence
            ? "partial"
            : "pending",
    receipt,
    resolvesConflict: receipt?.resolvesConflict === true,
  });
}
