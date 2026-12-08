import { findAgyToolResults } from "./tmp_function/history-tool-results.mjs";
import { nativeStepStatus } from "./native-turn-binding.mjs";
export async function nativeTaskFacts(session, snapshot) {
  const tasks = { ...session.nativeTasks };
  const results = findAgyToolResults(
    snapshot.steps
      .filter((s) => s.tool === "invoke_subagent")
      .map((s) => s.callId),
    [session.nativeId],
  );
  for (const step of snapshot.steps) {
    if (!["run_command", "invoke_subagent"].includes(step.tool)) continue;
    // TaskDetails establishes a command's identity independently of the tool call.
    if (step.tool === "run_command" && !step.taskId) {
      for (const [id, task] of Object.entries(tasks))
        if (task.nativeToolCallId === step.callId && !task.nativeTaskId)
          delete tasks[id];
      continue;
    }
    let child;
    if (step.tool === "invoke_subagent") {
      // AGY 1.5.25's verified native tool response wraps this JSON object.
      const body = results.get(step.callId)?.text;
      const object = body && /\{[\s\S]*\}/.exec(body)?.[0];
      if (object) child = JSON.parse(object);
    }
    const kind = child
      ? "subagent"
      : step.tool === "invoke_subagent"
        ? "subagent"
        : step.arguments?.IsDaemon
          ? "daemon"
          : "command";
    const id = child?.conversationId || step.taskId || step.callId;
    const previous =
      session.nativeTasks?.[id] ||
      Object.values(tasks).find((t) => t.nativeToolCallId === step.callId);
    for (const [oldId, task] of Object.entries(tasks))
      if (oldId !== id && task.nativeToolCallId === step.callId)
        delete tasks[oldId];
    let status = nativeStepStatus(step.status);
    if (kind === "subagent") {
      const idleNotice = snapshot.steps.find(
        (s) =>
          s.type === 101 && s.message.includes(`Subagent ${id} has gone idle`),
      );
      if (idleNotice) status = "completed";
      else if (["failed", "cancelled"].includes(status)) {
        // The invoke_subagent call itself failed or was cancelled.
      } else if (previous?.status === "completed") status = "completed";
      else if (snapshot.idle && snapshot.fullyIdle) status = "completed";
      else status = "unknown";
    }
    if (
      (previous?.nativeTaskId || previous?.nativeSubagentId) &&
      ["completed", "failed", "cancelled", "interrupted", "orphaned"].includes(
        previous?.status,
      )
    )
      status = previous.status;
    const origin = session.turns.find(
      (t) =>
        t.items.some((i) => i.id === step.callId) ||
        (t.nativeExecution?.runId === step.runId &&
          t.nativeExecution?.trajectoryId === step.trajectoryId),
    );
    const goalRun = session.goalRuns?.[origin?.goalRunId ?? origin?.id];
    tasks[id] = {
      ...previous,
      id,
      nativeTaskId: step.taskId || undefined,
      nativeSessionId: session.nativeId,
      nativeSubagentId: child?.conversationId,
      nativeToolCallId: step.callId,
      nativeRunId: step.runId,
      trajectoryId: step.trajectoryId,
      threadId: session.id,
      originTurnId: origin?.id,
      ...(goalRun && {
        goalId: goalRun.goalId,
        nativeBinding: goalRun.nativeBinding,
      }),
      source: "native",
      kind,
      status,
      command: step.arguments?.CommandLine,
      title: step.arguments?.toolSummary || step.arguments?.Role || step.tool,
      logPath: child?.logAbsoluteUri || step.logPath,
      startedAt: step.startedAt,
      ...(["completed", "failed", "cancelled"].includes(status) && {
        completedAt:
          previous?.completedAt ||
          (kind === "subagent"
            ? snapshot.steps.find(
                (s) =>
                  s.type === 101 &&
                  s.message.includes(`Subagent ${id} has gone idle`),
              )?.startedAt || step.completedAt
            : step.completedAt),
      }),
    };
  }
  return tasks;
}
