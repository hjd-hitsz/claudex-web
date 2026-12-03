import { factId, bindingId } from "./identity.mjs";
import { legacyExecution } from "./legacy-states.mjs";

const layer = (source, allow, detail) => ({
  version: 1,
  source,
  allow,
  detail,
});
const capabilities = [
  "execution",
  "workspace.read",
  "workspace.write",
  "network",
  "message.accept",
];

// Native adapters supply their authorized Task and frozen executor selection.
export function createExecutionAdmission(
  ledger,
  wake,
  generationFor = () => null,
) {
  function record(runtimeId, actor, input, task) {
    const step = task.steps.at(-1);
    const previous = ledger
      .nativeExchanges(task.id)
      .find(
        (item) =>
          item.executionWorkId &&
          item.envelope?.nativeTaskId === task.id &&
          item.envelope.nativeStepId === step.id &&
          ledger.get("binding", item.from)?.runtimeId === runtimeId,
      );
    if (previous) return previous;
    const from = { runtimeId, threadId: actor.threadId };
    const allow =
      task.scope === "research"
        ? ["execution", "workspace.read", "message.accept"]
        : capabilities;
    const exchange = ledger.admit({
      from,
      to: task.executor
        ? {
            runtimeId: task.executor.runtimeId,
            threadId: task.executor.threadId,
          }
        : null,
      body: step.request,
      key: input.request_id,
      namespace: "ask.request",
      generationId: generationFor(runtimeId),
      routeKey: task.target + ":" + task.id,
      work: true,
      taskId: factId("task", runtimeId, task.id),
      required: ["execution", "workspace.read"],
      fulfillment: "execution_result",
      layers: {
        target: layer(
          "native-executor-selection",
          capabilities,
          task.selection,
        ),
        session: layer("native-task-authorization", capabilities, {
          runtimeId,
          parentId: task.parentId,
          turnId: actor.turnId,
        }),
        task: layer("native-task-scope", allow, { scope: task.scope }),
        entry: layer("execution-entry-v1", capabilities),
      },
      envelope: {
        nativeTaskId: task.id,
        nativeStepId: step.id,
        requestId: input.request_id,
        workContract: true,
      },
    });
    ledger.recordExecution(exchange.id, legacyExecution(task.status));
    return exchange;
  }
  function result(envelope, task, notice, runtimeId) {
    const from = task.executor
      ? {
          ...envelope.from,
          runtimeId: task.executor.runtimeId,
          threadId: task.executor.threadId,
        }
      : null;
    const to = { ...envelope.to, runtimeId };
    const allow = ["message.accept"];
    const original = ledger
      .nativeExchanges(task.id)
      .find(
        (item) =>
          item.envelope?.nativeTaskId === task.id &&
          item.envelope?.nativeStepId === notice.stepId &&
          ledger.get("binding", item.from)?.runtimeId === runtimeId,
      );
    if (original?.executionWorkId)
      ledger.recordExecution(original.id, legacyExecution(task.status), {
        nativeExecutor: task.executor,
      });
    const exchange = ledger.admit({
      id: envelope.id,
      from,
      actor: to,
      to,
      body: envelope.body,
      namespace: "ask.notice",
      generationId: from && generationFor(from.runtimeId),
      targetGenerationId: generationFor(runtimeId),
      workVisible: true,
      delegated: true,
      recovered:
        notice.status === "submitting" ? { legacyNotice: notice.id } : null,
      key: notice.id,
      taskId: original?.taskId ?? factId("task", runtimeId, task.id),
      taskOwner: bindingId(runtimeId, to.threadId),
      required: allow,
      layers: Object.fromEntries(
        ["target", "session", "task", "entry"].map((name) => [
          name,
          layer("native-result-" + name, allow),
        ]),
      ),
      envelope: {
        ...envelope,
        to: undefined,
        from: undefined,
        nativeTaskId: task.id,
        nativeStepId: notice.stepId,
        presentationFrom: envelope.from,
        ...(notice.status === "submitting" &&
          envelope.serializedText && {
            recoveredText: envelope.serializedText,
          }),
      },
    });
    wake();
    const delivery = ledger.get("delivery", exchange.deliveryId);
    return {
      status:
        delivery.phase === "delivered"
          ? "delivered"
          : delivery.phase === "failed"
            ? "failed"
            : "deferred",
      dimensions: { delivery },
    };
  }
  return { record, result };
}
