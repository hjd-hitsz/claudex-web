const terminal = new Set(["delivered", "failed", "closed_unresolved"]);

// One pump per recipient serializes submissions; reconciliation always precedes retry.
export function createDeliveryEngine({
  ledger,
  adapterFor,
  generationFor,
  authorize = async () => false,
  reportError = console.error,
  retryMs = 5000,
}) {
  const active = new Map();
  let timer;
  let stopped = false;
  async function deliver(exchange) {
    let delivery = ledger.get("delivery", exchange.deliveryId);
    if (terminal.has(delivery.phase)) return;
    const binding = ledger.get("binding", exchange.to);
    const adapter = binding && adapterFor(binding.runtimeId);
    if (!adapter) return;
    const envelope = {
      id: exchange.id,
      from:
        ledger.get("binding", exchange.from) ??
        exchange.envelope?.presentationFrom,
      to: binding,
      body: exchange.body,
      replyTo: exchange.replyTo,
      deliveryPolicy: { persistentTracking: true },
      ...exchange.envelope,
    };
    if (
      delivery.phase === "reconcile_pending" ||
      delivery.phase === "submitting" ||
      delivery.reconcileRequired
    ) {
      const attempt = ledger
        .attempts(delivery.id)
        .find(({ id }) => id === delivery.attemptId);
      const outcome = await adapter.reconcile(envelope, {
        ...(delivery.receipt ?? {}),
        persistentTracking: true,
      });
      // Native adapters explicitly establish absence before a second submission.
      const phase =
        outcome.status === "delivered"
          ? "delivered"
          : outcome.status === "deferred"
            ? outcome.safeToRetry
              ? "pending"
              : "waiting"
            : outcome.status === "failed"
              ? "failed"
              : "reconcile_pending";
      ledger.observe(delivery.id, attempt, phase, outcome);
      return;
    }
    const target = await adapter.readThread(binding.threadId);
    if (
      !target ||
      target.archived ||
      target.canAcceptDirectInput === false ||
      target.discoverable === false
    ) {
      ledger.transition(delivery.id, "waiting", {
        reason: target?.archived
          ? "Target is archived"
          : "Target is not writable",
      });
      return;
    }
    if (delivery.phase === "waiting")
      delivery = ledger.transition(delivery.id, "pending");
    if (!exchange.contract.policySnapshot && !(await authorize(exchange))) {
      ledger.transition(delivery.id, "waiting", {
        reason: "Awaiting native policy evidence",
      });
      return;
    }
    const generation = generationFor(binding.runtimeId);
    if (!generation || adapterFor(binding.runtimeId) !== adapter) return;
    const attempt = ledger.claim(delivery.id, generation);
    if (!attempt) return;
    try {
      const outcome = await adapter.deliver(envelope);
      const phase =
        outcome.status === "delivered"
          ? "delivered"
          : outcome.status === "deferred"
            ? "waiting"
            : outcome.status === "failed"
              ? "failed"
              : "reconcile_pending";
      ledger.observe(delivery.id, attempt, phase, {
        ...outcome,
        ...(outcome.status === "deferred" && { safeToRetry: true }),
      });
    } catch (error) {
      ledger.observe(delivery.id, attempt, "reconcile_pending", {
        reason: error.message,
      });
    }
  }
  async function pump() {
    if (stopped) return;
    const groups = Map.groupBy(
      ledger
        .all("exchange")
        .filter(
          (item) =>
            !item.executionWorkId &&
            !terminal.has(ledger.get("delivery", item.deliveryId).phase),
        ),
      ({ to }) => to,
    );
    for (const [binding, exchanges] of groups) {
      if (active.has(binding)) continue;
      const job = (async () => {
        for (const exchange of exchanges) {
          if (stopped) break;
          await deliver(exchange);
          const phase = ledger.get("delivery", exchange.deliveryId).phase;
          if (phase !== "delivered" && phase !== "failed") break;
        }
      })()
        .catch(reportError)
        .finally(() => active.delete(binding));
      active.set(binding, job);
    }
    await Promise.all(active.values());
  }
  return {
    pump,
    start() {
      ledger.recover();
      timer = setInterval(() => pump().catch(reportError), retryMs);
      pump().catch(reportError);
    },
    closeUnresolved(exchangeId, actor) {
      const exchange = ledger.get("exchange", exchangeId);
      const binding = ledger.get(
        "binding",
        exchange?.initiator ?? exchange?.from,
      );
      if (
        !binding ||
        binding.runtimeId !== actor.runtimeId ||
        binding.threadId !== actor.threadId
      )
        throw new Error("Only the initiator can close delivery");
      return ledger.transition(exchange.deliveryId, "closed_unresolved", {
        reason: "Initiator closed tracking",
      });
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      await Promise.allSettled(active.values());
    },
  };
}
