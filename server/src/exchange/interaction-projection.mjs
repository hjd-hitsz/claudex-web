import { evidenceCases } from "./evidence-cases.mjs";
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
  const cases = evidenceCases({
    get,
    put,
    append: (id, record) =>
      db
        .prepare("INSERT INTO evidence(delivery,record) VALUES (?,?)")
        .run(id, JSON.stringify({ ...record, observedAt: Date.now() })),
  });
  const decisions = Object.values(task.decisions ?? {}).filter(
    (decision) =>
      decision.native.params?.turnId === step.turnId ||
      step.turnIds?.includes(decision.native.params?.turnId),
  );
  for (const row of db
    .prepare(
      "SELECT record FROM entities WHERE kind='interaction' AND json_extract(record,'$.exchangeId')=?",
    )
    .all(exchange.id)) {
    const item = JSON.parse(row.record);
    if (
      ["waiting_input", "waiting_approval"].includes(item.phase) &&
      item.requestId !== current?.localId &&
      !task.decisions?.[item.requestId] &&
      (step.supersededAt ||
        !["accepted", "starting", "running", "waiting"].includes(task.status))
    )
      put("interaction", {
        ...item,
        phase: "cancelled",
        closed: {
          at: Date.now(),
          finalPhase: "cancelled",
          reason: "owning execution ended or replaced",
        },
      });
  }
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
          closed: decision?.closed ?? { at: Date.now(), finalPhase: phase },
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
      cases.open(
        evidenceId,
        `Native request ${String(record.native.id)} consumed response attempt ${attempt.id} for persisted decision ${decision.id}`,
        { exchangeId: exchange.id, interactionId: id, attemptId: attempt.id },
      );
      const previous = get("evidence_case", evidenceId);
      const observation = decision.observations?.find(
        (item) => item.attemptId === attempt.id && item.verdict,
      );
      const verdict =
        observation?.verdict ??
        (decision.phase === "resolved"
          ? "verified"
          : decision.nativeReceipt
            ? "partial"
            : "pending");
      if (previous.phase !== verdict || !previous.evidenceVersion)
        cases.observe(evidenceId, {
          verdict,
          receipt: decision.nativeReceipt,
          observation,
        });
      if (terminal.has(decision.phase)) cases.close(evidenceId, decision.phase);
    }
    for (const observation of decision?.observations ?? []) {
      const observationKey = factId(
        "observation",
        id,
        JSON.stringify(observation),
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
            kind: "interaction_observation",
            interactionId: id,
            observationKey,
            observation,
            observedAt: Date.now(),
          }),
        );
    }
    if (record === current || !current) exchange.interactionId = id;
  }
}
