import { bindingId, factId } from "./identity.mjs";
import { legacyDelivery } from "./legacy-states.mjs";

export function legacyProjector(store, sourceId) {
  function binding(runtimeId, threadId, nativeId) {
    store.put("runtime", {
      ...store.get("runtime", runtimeId),
      id: runtimeId,
      provenance: "legacy_ledger",
    });
    const generation = store.generation(runtimeId, sourceId, "legacy_snapshot");
    const id = bindingId(runtimeId, threadId);
    store.put("binding", {
      id,
      runtimeId,
      threadId,
      nativeId:
        nativeId === undefined
          ? store.get("binding", id)
            ? store.get("binding", id).nativeId
            : threadId
          : nativeId,
      generationId: generation,
      provenance: "legacy_ledger",
    });
    return id;
  }
  function exchange({
    id,
    taskId,
    from,
    to,
    delivery,
    work = null,
    interaction = "none",
    raw,
    replyTo = null,
    fulfillment = "none",
  }) {
    const deliveryId = factId("delivery", id);
    const evidenceId = factId("evidence", id);
    const interactionId = factId("interaction", id);
    const phase = legacyDelivery(delivery);
    store.put("delivery", {
      id: deliveryId,
      exchangeId: id,
      phase,
      receipt: raw.receipt ?? null,
    });
    store.put("evidence_case", {
      id: evidenceId,
      exchangeId: id,
      phase:
        phase === "reconcile_pending" || work?.phase === "closed_unresolved"
          ? "open"
          : "not_required",
      sourceId,
    });
    store.put("interaction", {
      id: interactionId,
      exchangeId: id,
      phase: interaction,
    });
    if (work)
      store.put("execution_work", {
        ...work,
        id: factId("work", id),
        exchangeId: id,
      });
    store.put("exchange", {
      id,
      taskId,
      from,
      to,
      replyTo,
      deliveryId,
      evidenceId,
      interactionId,
      executionWorkId: work ? factId("work", id) : null,
      contract: {
        fulfillment,
        provenance: "legacy_snapshot",
        policySnapshot: null,
      },
      sourceId,
    });
  }
  function alias(runtimeId, owner, namespace, key, targetKind, targetId) {
    store.alias({
      runtimeId,
      bindingId: owner,
      namespace,
      key,
      targetKind,
      targetId,
    });
  }
  return { binding, exchange, alias };
}
