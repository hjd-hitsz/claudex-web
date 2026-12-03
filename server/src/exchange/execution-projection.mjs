import {
  factId,
  bindingId,
  generationId as connectionGenerationId,
} from "./identity.mjs";
import { legacyExecution } from "./legacy-states.mjs";
import { projectNativeInteractions } from "./interaction-projection.mjs";

// The execution driver supplies native observations. This reducer alone owns
// ExecutionWork transitions; the runtime document is a compatibility view.
export function projectExecution(
  { db, get, all, put, transition, observeWork, cases },
  runtimeId,
  task,
) {
  for (const exchange of all("exchange")) {
    if (
      !exchange.executionWorkId ||
      exchange.envelope?.nativeTaskId !== task.id ||
      get("binding", exchange.from)?.runtimeId !== runtimeId
    )
      continue;
    const step = task.steps.find(
      ({ id }) => id === exchange.envelope.nativeStepId,
    );
    if (!step) continue;
    const latest = step === task.steps.at(-1);
    const phase = latest
      ? legacyExecution(task.status)
      : step.result?.status === undefined
        ? "closed_unresolved"
        : legacyExecution(step.result.status);
    observeWork(exchange.id, phase, {
      nativeExecutor: task.executor ?? null,
      nativeTurnId: step.turnId ?? null,
    });
    if (task.executor) {
      const to = bindingId(task.executor.runtimeId, task.executor.threadId);
      put("binding", {
        id: to,
        ...task.executor,
        provenance: "native_execution_owner",
      });
      exchange.to = to;
    }
    const delivery = get("delivery", exchange.deliveryId);
    if (
      step.submittedAt &&
      !["delivered", "failed", "closed_unresolved"].includes(delivery.phase)
    ) {
      const executionRuntime =
        step.runtimeId ?? task.executor?.runtimeId ?? runtimeId;
      const generationId = step.connectionKey
        ? connectionGenerationId(executionRuntime, step.connectionKey)
        : factId("generation", runtimeId, task.id, step.id);
      put("generation", {
        id: generationId,
        kind: step.connectionKey ? "connection" : "legacy_snapshot",
        ...(step.connectionKey && { key: step.connectionKey }),
        sourceId: "native-execution-attempt",
        runtimeId: executionRuntime,
      });
      const attemptId =
        delivery.attemptId ?? factId("attempt", task.id, step.id);
      db.prepare("INSERT OR IGNORE INTO attempts VALUES (?,?,?,?)").run(
        attemptId,
        delivery.id,
        generationId,
        JSON.stringify({
          id: attemptId,
          deliveryId: delivery.id,
          generationId,
          idempotencyKey: step.id,
          submittedAt: step.submittedAt,
          source: "native-execution-ledger",
        }),
      );
      const evidenceId = exchange.evidenceId ?? factId("evidence", attemptId);
      cases.open(
        evidenceId,
        `Native recipient accepted execution attempt ${attemptId}`,
        { exchangeId: exchange.id, attemptId, generationId },
      );
      exchange.evidenceId = evidenceId;
      if (step.turnId && !get("evidence_case", evidenceId).closed)
        cases.observe(evidenceId, {
          verdict: "verified",
          attemptId,
          receipt: {
            turnId: step.turnId,
            runtimeId: executionRuntime,
            generationId,
          },
        });
      if (delivery.phase === "pending")
        transition(delivery.id, "submitting", { attemptId });
      if (step.turnId)
        transition(delivery.id, "delivered", {
          receipt: { turnId: step.turnId, source: "native-execution-owner" },
        });
    }
    projectNativeInteractions({ db, get, put }, exchange, task, step);
    put("exchange", exchange);
  }
}
