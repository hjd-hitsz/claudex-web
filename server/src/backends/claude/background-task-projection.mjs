import {
  backgroundTaskActive,
  backgroundTaskStatus,
  backgroundTaskTerminal,
} from "../../../../shared/background-task-state.mjs";

export const visibleNativeTask = (task) =>
  task?.is_backgrounded &&
  !task.ambient &&
  ["local_bash", "shell", "local_shell", "local_agent"].includes(
    task.task_type,
  );

// SDK run IDs sort in run order. Within a run, terminal facts survive late starts and levels.
export function mergeNativeTask(previous, message, patch) {
  if (previous?.run_id && message.run_id && message.run_id < previous.run_id)
    return previous;
  const newRun =
    message.run_id && previous?.run_id && message.run_id > previous.run_id;
  const base = newRun
    ? { task_id: previous.task_id, task_type: previous.task_type }
    : previous;
  const next = { ...base, ...message, ...patch };
  if (
    !newRun &&
    previous &&
    backgroundTaskTerminal(
      backgroundTaskStatus(previous.status, previous.reason),
    ) &&
    backgroundTaskActive(next.status)
  ) {
    next.status = previous.status;
    next.reason = previous.reason;
  }
  next.startedAt = base?.startedAt ?? Date.now();
  if (backgroundTaskTerminal(backgroundTaskStatus(next.status, next.reason)))
    next.completedAt = base?.completedAt ?? next.end_time ?? Date.now();
  return next;
}

export function nativeTaskView(task, session, threadId, query) {
  const status = backgroundTaskStatus(task.status, task.reason);
  return {
    id: task.task_id,
    threadId,
    backendId: "claude",
    source: "native",
    kind: task.task_type === "local_agent" ? "subagent" : "command",
    title: task.description || task.summary || "后台终端",
    command: task.command,
    status,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    summary: task.summary,
    originTurnId: task.originTurnId,
    reason: task.reason,
    canStop:
      backgroundTaskActive(status) && typeof query?.stopTask === "function",
    stopReason: "缺少原生任务控制连接，无法单独停止",
    cwd: session.cwd,
    ...(task.parent_task_id && {
      owner: {
        kind: "agent",
        id: task.parent_task_id,
        label:
          session.agents?.[`agent/${threadId}/${task.parent_task_id}`]?.name ||
          session.backgroundTasks[task.parent_task_id]?.description,
      },
    }),
  };
}
