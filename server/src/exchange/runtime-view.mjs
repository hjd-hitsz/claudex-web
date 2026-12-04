import { decodeRuntimeDocument } from "./runtime-codec.mjs";

// Native presentation APIs expose notice compatibility values from Delivery.
// Only the Delivery engine writes the underlying delivery fact.
export function runtimeView(ledger, value) {
  const state = decodeRuntimeDocument(value);
  state.notices = Object.fromEntries(
    Object.entries(state.notices ?? {}).map(([id, notice]) => [
      id,
      { ...notice },
    ]),
  );
  for (const notice of Object.values(state.notices ?? {})) {
    const exchange = ledger.get(
      "exchange",
      notice.stepId ?? notice.id.slice(0, -":result".length),
    );
    if (!exchange || exchange.executionWorkId) continue;
    const delivery = ledger.get("delivery", exchange.deliveryId);
    notice.status =
      {
        delivered: "delivered",
        failed: "failed",
        closed_unresolved: "superseded",
        submitting: "submitting",
        reconcile_pending: "submitting",
      }[delivery.phase] ?? "queued";
  }
  return state;
}
