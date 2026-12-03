import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { noticeResult } from "../backends/delegation/call-chain.mjs";
import { traceId } from "../backends/delegation/trace-ids.mjs";
import { delegationNotice } from "../backends/agy/delegation-delivery.mjs";
import { createExecutionAdmission } from "./execution-admission.mjs";

export function projectRuntimeDocument(
  ledger,
  state,
  { format, runtimeId, changedTasks },
) {
  const admission = createExecutionAdmission(ledger, () => {});
  for (const task of Object.values(state.tasks ?? {})) {
    if (changedTasks && !changedTasks.has(task.id)) continue;
    const owner = task.sourceRuntime ?? runtimeId;
    if (!owner)
      throw new Error(
        "Execution document requires its source runtime identity",
      );
    const threadId =
      format === "agy_json"
        ? task.parentId
        : resourceTarget(task.parentId).nativeId;
    for (const step of task.steps) {
      const receipt = Object.values(state.receipts ?? {}).find(
        (item) =>
          item.taskId === task.id &&
          item.input?.request?.trim() === step.request,
      );
      const key =
        step.requestId ?? receipt?.input.request_id ?? "legacy-step-" + step.id;
      admission.record(
        owner,
        { threadId, turnId: step.parentTurnId },
        { request_id: key },
        {
          ...task,
          status:
            step === task.steps.at(-1)
              ? task.status
              : (step.result?.status ?? "unknown"),
          steps: [step],
        },
      );
    }
    ledger.projectExecution(owner, task);
    for (const notice of Object.values(state.notices ?? {})) {
      if (
        notice.taskId !== task.id ||
        notice.kind !== "result" ||
        !["queued", "submitting"].includes(notice.status)
      )
        continue;
      const stepId = notice.stepId ?? notice.id.slice(0, -":result".length);
      let envelope;
      if (format === "agy_json") {
        const presentation = delegationNotice(notice, task);
        envelope = {
          id: stepId,
          from: { title: task.target === "codex" ? "Codex" : "Claude Code" },
          to: { threadId },
          body: presentation.prompt[0].text,
          serializedText: presentation.prompt[0].text,
          presentationItems: presentation.items,
        };
      } else {
        const queued = notice.status === "queued";
        envelope = {
          id: stepId,
          ...((queued || notice.wireId) && { displayId: traceId(stepId) }),
          delegation: true,
          from: { title: task.target === "codex" ? "Codex" : "Claude Code" },
          to: { threadId },
          body: JSON.stringify({
            task_id: queued ? traceId(task.id) : (notice.wireId ?? task.id),
            ...(queued ? noticeResult(notice, task) : notice.payload),
          }),
        };
      }
      admission.result(envelope, task, { ...notice, stepId }, owner);
    }
    for (const exchange of ledger.nativeExchanges(task.id)) {
      if (
        exchange.envelope?.nativeTaskId !== task.id ||
        exchange.executionWorkId ||
        ledger.get("task", exchange.taskId)?.owner !==
          ledger.get("exchange", exchange.id)?.initiator
      )
        continue;
      const notice =
        state.notices?.[exchange.envelope.nativeStepId + ":result"];
      if (
        notice?.status === "superseded" &&
        !["delivered", "failed", "closed_unresolved"].includes(
          ledger.get("delivery", exchange.deliveryId).phase,
        )
      )
        ledger.transition(exchange.deliveryId, "closed_unresolved", {
          reason: "Initiator replaced the execution step",
        });
    }
  }
}
