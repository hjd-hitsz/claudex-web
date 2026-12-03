import { factId } from "./identity.mjs";

export function evidenceCases({ get, put, append }) {
  function open(id, proposition, identity) {
    const old = get("evidence_case", id);
    if (old) {
      if (old.proposition !== proposition)
        throw new Error("Evidence proposition is immutable");
      return old;
    }
    const record = {
      ...identity,
      id,
      proposition,
      phase: "pending",
      evidenceVersion: 0,
    };
    put("evidence_case", record);
    return record;
  }
  function close(id, reason) {
    const current = get("evidence_case", id);
    if (!current) throw new Error("EvidenceCase does not exist");
    if (current.closed) return current;
    const next = {
      ...current,
      closed: {
        at: Date.now(),
        reason,
        finalPhase: current.phase,
        evidenceVersion: current.evidenceVersion,
      },
    };
    put("evidence_case", next);
    return next;
  }
  function observe(id, observation) {
    const current = get("evidence_case", id);
    if (!current) throw new Error("EvidenceCase does not exist");
    const version = current.evidenceVersion + 1;
    append(id, {
      kind: current.closed ? "late_evidence" : "evidence",
      caseId: id,
      version,
      observation,
    });
    if (current.closed) {
      // Preserve the original conclusion. Contradictory late facts get a
      // linked open case whose proposition is the same operation.
      const contradiction =
        (current.phase === "verified" && observation.verdict === "refuted") ||
        (current.phase === "refuted" && observation.verdict === "verified");
      if (contradiction) {
        const related = factId("evidence", id, JSON.stringify(observation));
        open(related, current.proposition, {
          relatedCaseId: id,
          attemptId: current.attemptId,
        });
        if (!get("evidence_case", related).evidenceVersion)
          observe(related, { ...observation, verdict: "conflict" });
      }
      return current;
    }
    const verdict = observation.verdict ?? "partial";
    if (
      !["pending", "partial", "verified", "refuted", "conflict"].includes(
        verdict,
      )
    )
      throw new Error("Invalid evidence verdict");
    const mismatched =
      observation.attemptId &&
      current.attemptId &&
      observation.attemptId !== current.attemptId;
    const phase = mismatched
      ? "conflict"
      : current.phase === "conflict" && !observation.resolvesConflict
        ? "conflict"
        : verdict;
    const next = { ...current, phase, evidenceVersion: version };
    put("evidence_case", next);
    return ["verified", "refuted"].includes(phase)
      ? close(id, "native evidence")
      : next;
  }
  return { open, observe, close };
}
