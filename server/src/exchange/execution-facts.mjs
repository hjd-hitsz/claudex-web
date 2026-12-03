const terminal = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "closed_unresolved",
]);

// All native and delegated observations pass this owner before advancing work.
export function executionFacts({ get, put, append }) {
  return (exchangeId, phase, detail = {}) => {
    const exchange = get("exchange", exchangeId);
    const current = get("execution_work", exchange.executionWorkId);
    if (!current) throw new Error("ExecutionWork does not exist");
    if (current.closed || terminal.has(current.phase)) {
      if (phase !== current.phase)
        append(current.id, { kind: "late_execution", phase, detail });
      return current;
    }
    if (current.phase === "running" && ["accepted", "starting"].includes(phase))
      return current;
    const next = {
      ...current,
      ...detail,
      phase,
      ...(terminal.has(phase) && {
        closed: { at: Date.now(), finalPhase: phase },
      }),
    };
    put("execution_work", next);
    return next;
  };
}
