import { factId } from "./identity.mjs";
import { executionPolicy } from "./policy.mjs";

// Direct native turns are executable work without a delegation relationship.
// Native parent metadata adds the separate subagent relationship when present.
export function observeNativeWork({
  ledger,
  backend,
  threadId,
  turn,
  parentThreadId,
}) {
  if (!turn?.id || !threadId) return;
  const runtimeId = ledger.registerRuntime(backend);
  if (
    ledger
      .all("execution_work")
      .some(
        (work) =>
          work.nativeExecutor?.runtimeId === runtimeId &&
          work.nativeExecutor?.threadId === threadId &&
          ledger.get("exchange", work.exchangeId)?.envelope?.nativeTaskId,
      )
  )
    return;
  parentThreadId ??= ledger
    .all("binding")
    .find((item) => item.runtimeId === runtimeId && item.threadId === threadId)
    ?.nativeParent?.threadId;
  const binding = { runtimeId, threadId };
  const policy = executionPolicy(
    "implementation",
    { model: turn.model },
    { threadId },
  );
  const parent = parentThreadId
    ? { runtimeId, threadId: parentThreadId }
    : binding;
  const exchange = ledger.admit({
    from: parent,
    to: binding,
    namespace: "native.turn",
    key: turn.id,
    body: "Native execution",
    work: true,
    delegated: false,
    nativeParent: parentThreadId
      ? { runtimeId, threadId: parentThreadId }
      : null,
    required: ["execution"],
    layers: policy.layers,
  });
  const phase =
    {
      inProgress: "running",
      completed: "completed",
      failed: "failed",
      interrupted: "interrupted",
    }[turn.status] ?? "running";
  ledger.observeLocalExecution(exchange.id, phase, {
    nativeExecutor: binding,
    nativeTurnId: turn.id,
  });
  const delivery = ledger.get("delivery", exchange.deliveryId);
  if (delivery.phase === "pending") {
    const attempt = ledger.claim(
      delivery.id,
      ledger.generation(runtimeId, "native-turn-" + turn.id),
    );
    ledger.observe(delivery.id, attempt, "delivered", {
      turnId: turn.id,
      source: "native-turn",
    });
  }
  return factId("task", exchange.id);
}
