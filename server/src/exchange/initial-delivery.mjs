import { factId } from "./identity.mjs";

export function initialDelivery(db, put, request, id, exchangeId) {
  let attemptId = null;
  if (request.recovered) {
    const generationId = factId("generation", "legacy-result", exchangeId);
    put("generation", {
      id: generationId,
      kind: "legacy_snapshot",
      sourceId: "legacy-result-recovery",
    });
    attemptId = factId("attempt", generationId, exchangeId);
    db.prepare("INSERT INTO attempts VALUES (?,?,?,?)").run(
      attemptId,
      id,
      generationId,
      JSON.stringify({
        id: attemptId,
        deliveryId: id,
        generationId,
        idempotencyKey: exchangeId,
        source: "legacy-result-recovery",
      }),
    );
  }
  return {
    id,
    exchangeId,
    phase: request.recovered ? "reconcile_pending" : "pending",
    revision: 0,
    attemptId,
    receipt: request.recovered ?? null,
  };
}
