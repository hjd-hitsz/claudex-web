import { factId, bindingId } from "./identity.mjs";
import { legacyDelivery } from "./legacy-states.mjs";

// Called inside the live ledger transaction. Sources are read by a separate,
// read-only SQLite connection; no legacy repair/open operation is involved.
export function importLiveMessages({ db, get, put }, rows, sourceId) {
  for (const row of rows) {
    const raw = JSON.parse(row.record);
    const from = {
      ...raw.from,
      runtimeId: row.sender_runtime,
      threadId: row.sender,
    };
    const to = {
      ...raw.to,
      runtimeId: row.recipient_runtime,
      threadId: row.recipient,
    };
    const existing = get("exchange", row.id);
    if (existing) {
      if (
        existing.body !== raw.body ||
        existing.from !== bindingId(from.runtimeId, from.threadId) ||
        existing.to !== bindingId(to.runtimeId, to.threadId)
      )
        throw new Error("Legacy/live message reconciliation conflict");
      continue;
    }
    const taskId = factId("task", row.id);
    const deliveryId = factId("delivery", row.id);
    const interactionId = factId("interaction", row.id);
    const generationId = factId("generation", sourceId);
    put("generation", { id: generationId, kind: "legacy_snapshot", sourceId });
    for (const address of [from, to])
      put("binding", {
        ...address,
        id: bindingId(address.runtimeId, address.threadId),
        generationId,
      });
    put("task", {
      id: taskId,
      owner: bindingId(from.runtimeId, from.threadId),
      workVisible: false,
      constraints: {},
      sourceId,
    });
    const needsReconcile = ["queued", "dispatching", "unknown"].includes(
      row.status,
    );
    const phase = needsReconcile
      ? "reconcile_pending"
      : legacyDelivery(row.status);
    const attemptId = needsReconcile
      ? factId("attempt", sourceId, row.id)
      : null;
    if (attemptId)
      db.prepare("INSERT INTO attempts VALUES (?,?,?,?)").run(
        attemptId,
        deliveryId,
        generationId,
        JSON.stringify({
          id: attemptId,
          deliveryId,
          generationId,
          idempotencyKey: row.id,
          sourceId,
        }),
      );
    put("delivery", {
      id: deliveryId,
      exchangeId: row.id,
      phase,
      revision: 0,
      attemptId,
      receipt: JSON.parse(row.receipt),
      ...(["delivered", "failed", "closed_unresolved"].includes(phase) && {
        closed: { phase, sourceId },
      }),
    });
    put("interaction", {
      id: interactionId,
      exchangeId: row.id,
      phase: raw.waitingForReply ? "waiting_peer" : "none",
    });
    put("exchange", {
      id: row.id,
      taskId,
      from: bindingId(from.runtimeId, from.threadId),
      to: bindingId(to.runtimeId, to.threadId),
      deliveryId,
      interactionId,
      executionWorkId: null,
      evidenceId: null,
      body: raw.body,
      replyTo: row.reply_to,
      acceptedAt: raw.acceptedAt,
      sourceId,
      contract: {
        fulfillment: raw.expectReply ? "peer_reply" : "none",
        policySnapshot: null,
        provenance: "legacy_snapshot",
        required: ["message.accept"],
      },
      envelope: {
        requestId: row.request,
        expectReply: Boolean(raw.expectReply),
        waitingForReply: Boolean(raw.waitingForReply),
      },
    });
    db.prepare("INSERT INTO cutovers VALUES (?,?,?)").run(
      row.id,
      "exchange-service",
      JSON.stringify({
        sourceId,
        previousOwner: "conversation-manager",
        rollback: "legacy-retained-readonly",
        switchedAt: new Date().toISOString(),
      }),
    );
  }
  return rows.length;
}
