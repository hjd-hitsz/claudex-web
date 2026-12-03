import { factId, generationId } from "./identity.mjs";
import { requestActivity } from "../conversation-manager/request-activity.mjs";

const terminal = new Set(["resolved", "cancelled"]);
export function projectNativeInteractions(
  { db, get, put },
  exchange,
  task,
  step,
) {
  const current = step === task.steps.at(-1) ? task.request : null;
  const decisions = Object.values(task.decisions ?? {}).filter(
    (decision) =>
      decision.native.params?.turnId === step.turnId ||
      step.turnIds?.includes(decision.native.params?.turnId),
  );
  for (const record of [...decisions, ...(current ? [current] : [])]) {
    const requestId = record.localId ?? record.id;
    const id = factId("interaction", exchange.id, requestId);
    const old = get("interaction", id);
    const decision = task.decisions?.[requestId];
    if (!old || !terminal.has(old.phase)) {
      const phase =
        decision?.phase ??
        (requestActivity(record.native.method, record.native.params) ===
        "waitingForApproval"
          ? "waiting_approval"
          : "waiting_input");
      const runtimeId = record.runtimeId ?? task.executor?.runtimeId;
      const generation =
        record.connectionKey && runtimeId
          ? generationId(runtimeId, record.connectionKey)
          : null;
      if (generation)
        put("generation", {
          id: generation,
          runtimeId,
          key: record.connectionKey,
          kind: "connection",
        });
      put("interaction", {
        id,
        exchangeId: exchange.id,
        phase,
        nativeRequestId: record.native.id,
        requestId,
        generationId: generation,
        native: record.native,
        ...(decision && {
          decision: {
            id: decision.id,
            result: decision.result,
            error: decision.error,
            persistedAt: decision.persistedAt,
          },
          attempts: decision.attempts ?? [],
          nativeReceipt: decision.nativeReceipt ?? null,
        }),
        ...(terminal.has(phase) && {
          closed: { at: Date.now(), finalPhase: phase },
        }),
      });
    } else if (
      decision?.nativeReceipt &&
      JSON.stringify(old.nativeReceipt) !==
        JSON.stringify(decision.nativeReceipt)
    ) {
      const observationKey = factId(
        "observation",
        id,
        JSON.stringify(decision.nativeReceipt),
      );
      if (
        !db
          .prepare(
            "SELECT 1 FROM evidence WHERE json_extract(record,'$.observationKey')=?",
          )
          .get(observationKey)
      )
        db.prepare("INSERT INTO evidence(delivery,record) VALUES (?,?)").run(
          exchange.deliveryId,
          JSON.stringify({
            kind: "late_interaction_receipt",
            interactionId: id,
            observationKey,
            receipt: decision.nativeReceipt,
            observedAt: Date.now(),
          }),
        );
    }
    for (const attempt of decision?.attempts ?? []) {
      const evidenceId = factId("evidence", id, attempt.id);
      const existing = get("evidence_case", evidenceId);
      if (existing?.closed) continue;
      const phase =
        decision.phase === "resolved"
          ? "verified"
          : decision.nativeReceipt
            ? "partial"
            : "pending";
      put("evidence_case", {
        id: evidenceId,
        exchangeId: exchange.id,
        interactionId: id,
        attemptId: attempt.id,
        phase,
        proposition: `Native request ${String(record.native.id)} consumed response attempt ${attempt.id} for persisted decision ${decision.id}`,
        evidenceVersion: decision.nativeReceipt ? 1 : 0,
        ...(terminal.has(decision.phase) && {
          closed: {
            finalPhase: phase,
            evidenceVersion: decision.nativeReceipt ? 1 : 0,
            reason: decision.phase,
          },
        }),
      });
    }
    if (record === current || !current) exchange.interactionId = id;
  }
}
