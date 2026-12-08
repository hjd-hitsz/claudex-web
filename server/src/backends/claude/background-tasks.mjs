import { reconcileBackgroundTasks } from "./background-task-reconciliation.mjs";
import { isAbsolute } from "node:path";
import { readTaskLog } from "../../../../packages/background-terminal/log.mjs";
import { page } from "./history.mjs";
import { createClaudeAgentActivity } from "./agent-activity.mjs";
import { captureNativeProcesses } from "./process-ownership.mjs";
import {
  mergeNativeTask,
  nativeTaskView,
  visibleNativeTask,
} from "./background-task-projection.mjs";
import { backgroundTaskActive } from "../../../../shared/background-task-state.mjs";

export const shellTask = (task) =>
  task?.is_backgrounded &&
  !task.ambient &&
  ["local_bash", "shell", "local_shell"].includes(task.task_type);
const activeTask = (task) =>
  ["running", "pending", "unknown"].includes(task.status);
export const runningBackgroundTask = (task) =>
  ["running", "pending"].includes(task.status);

export function createBackgroundTasks({ storage, save, emit }) {
  const owners = new Map();
  const hasOwner = (threadId, taskId) => {
    const process = owners.get(`${threadId}/${taskId}`);
    return Boolean(
      process && !process.ended && !process.retired && process.query,
    );
  };
  const reconcile = () => reconcileBackgroundTasks(storage, hasOwner);
  const recordAgent = createClaudeAgentActivity(save, emit);
  async function event(threadId, message, process) {
    if (message.type !== "system") return;
    const subtype = message.subtype;
    if (
      ["task_started", "background_tasks_changed"].includes(subtype) &&
      process.child?.pid
    ) {
      const { owner, children } = await captureNativeProcesses(
        process.child.pid,
      );
      await save(threadId, (s) => ({
        ...s,
        nativeProcess: owner,
        nativeChildren: children,
      }));
    }
    if (subtype === "background_tasks_changed") {
      const live = new Set(message.tasks.map((task) => task.task_id));
      for (const task of message.tasks)
        owners.set(`${threadId}/${task.task_id}`, process);
      await save(threadId, (s) => {
        const tasks = { ...s.backgroundTasks };
        for (const [id, task] of Object.entries(tasks))
          if (
            task.is_backgrounded &&
            activeTask(task) &&
            !live.has(id) &&
            owners.get(`${threadId}/${id}`) === process
          )
            tasks[id] = {
              ...task,
              status: "unknown",
              reason: "awaiting_native_terminal",
              awaitingTerminalAt: task.awaitingTerminalAt ?? Date.now(),
            };
        for (const task of message.tasks) {
          const previous = tasks[task.task_id];
          tasks[task.task_id] = mergeNativeTask(previous, task, {
            status: "running",
            is_backgrounded: true,
          });
        }
        return { ...s, backgroundTasks: tasks };
      });
    } else if (
      [
        "task_started",
        "task_progress",
        "task_updated",
        "task_notification",
      ].includes(subtype)
    ) {
      const id = message.task_id;
      owners.set(`${threadId}/${id}`, process);
      if (subtype === "task_started" && message.task_type === "local_agent")
        await recordAgent(threadId, {
          agentId: id,
          parentNativeId: message.session_id,
          agentType: message.subagent_type,
          toolUseId: message.tool_use_id,
          name: message.description,
          prompt: message.prompt,
          turnId: process.lastTurnId,
          kind: "started",
        });
      await save(threadId, (s) => ({
        ...s,
        backgroundTasks: {
          ...s.backgroundTasks,
          [id]: mergeNativeTask(s.backgroundTasks?.[id], message, {
            originTurnId:
              s.backgroundTasks?.[id]?.originTurnId || process.lastTurnId,
            ...message.patch,
            ...(subtype === "task_notification" && { notifiedAt: Date.now() }),
            ...(subtype === "task_started" && {
              status: "running",
              notifiedAt: undefined,
            }),
          }),
        },
      }));
    } else return;
    emit("thread/backgroundTerminals/updated", {
      threadId,
      ...(subtype === "task_notification" && { taskId: message.task_id }),
    });
  }
  async function views(p) {
    await reconcile();
    const session = (await storage.read()).sessions[p.threadId];
    if (!session) throw new Error("对话不存在");
    const tasks = Object.values(session.backgroundTasks || {})
      .filter(visibleNativeTask)
      .map((task) =>
        nativeTaskView(
          task,
          session,
          p.threadId,
          hasOwner(p.threadId, task.task_id)
            ? owners.get(`${p.threadId}/${task.task_id}`).query
            : undefined,
        ),
      );
    return tasks;
  }
  async function records(p) {
    return (await views(p))
      .filter((t) => backgroundTaskActive(t.status))
      .map((t) => ({ ...t, processId: t.id }));
  }
  async function stopTask(threadId, taskId) {
    const process = owners.get(`${threadId}/${taskId}`);
    if (!hasOwner(threadId, taskId) || !process.query?.stopTask) {
      await save(threadId, (s) => ({
        ...s,
        backgroundTasks: {
          ...s.backgroundTasks,
          [taskId]: {
            ...s.backgroundTasks[taskId],
            ...(activeTask(s.backgroundTasks[taskId]) && {
              status: "unknown",
              reason: "native_task_control_unavailable",
            }),
          },
        },
      }));
      emit("thread/backgroundTerminals/updated", { threadId });
      if (
        !activeTask(
          (await storage.read()).sessions[threadId].backgroundTasks[taskId],
        )
      )
        return;
      // SDK task events expose no exclusive PID/PGID identity. Session ancestry
      // cannot establish which processes belong to this individual task.
      throw new Error("后台任务状态未知，缺少原生任务控制连接，无法单独停止。");
    }
    await process.query.stopTask(taskId);
    await save(threadId, (s) => ({
      ...s,
      backgroundTasks: {
        ...s.backgroundTasks,
        [taskId]: {
          ...s.backgroundTasks[taskId],
          ...(activeTask(s.backgroundTasks[taskId]) && {
            status: "stopped",
            completedAt: Date.now(),
          }),
        },
      },
    }));
    emit("thread/backgroundTerminals/updated", { threadId });
  }
  async function readTask({
    threadId,
    taskId,
    logOffset,
    logIdentity,
    logRevision,
    logCursor,
  }) {
    const task = (await storage.read()).sessions[threadId]?.backgroundTasks?.[
      taskId
    ];
    if (!visibleNativeTask(task)) throw new Error("该对话中没有此后台任务");
    const session = (await storage.read()).sessions[threadId];
    const details = nativeTaskView(
      task,
      session,
      threadId,
      owners.get(`${threadId}/${taskId}`)?.query,
    );
    const logPath = task.output_file;
    if (typeof logPath === "string" && isAbsolute(logPath)) {
      try {
        const log = await readTaskLog(
          logPath,
          logOffset,
          8192,
          logCursor === true
            ? {
                identity: logIdentity,
                revision: logRevision,
              }
            : undefined,
        );
        return { ...details, ...log, truncated: log.offset > 0, logPath };
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    const query = owners.get(`${threadId}/${taskId}`)?.query;
    if (!query?.getTaskOutput) throw new Error("原生后台终端输出当前不可读取");
    const result = await query.getTaskOutput(taskId);
    return {
      ...details,
      output: result.output,
      truncated: result.truncated,
    };
  }
  async function clean(p) {
    const data = await records(p);
    const results = await Promise.allSettled(
      data.map((task) => stopTask(p.threadId, task.processId)),
    );
    const errors = results.filter((r) => r.status === "rejected");
    if (errors.length)
      throw new Error(errors.map((r) => r.reason.message).join("\n"));
    return { stopped: data.length };
  }
  async function agentOutput(threadId, toolUseId) {
    const session = (await storage.read()).sessions[threadId];
    const agent = Object.entries(session?.agents || {}).find(
      ([, entry]) => entry.toolUseId === toolUseId,
    );
    if (agent) emit("lan/agents/transcriptUpdated", { threadId: agent[0] });
  }
  return {
    occupancy: reconcile,
    event,
    agentOutput,
    handlers: new Map([
      [
        "thread/backgroundTerminals/list",
        async (p) => page(await records(p), p),
      ],
      ["thread/backgroundTerminals/clean", clean],
      [
        "thread/backgroundTasks/list",
        async (p) => {
          const all = await views(p);
          return {
            tasks: all.filter((t) => backgroundTaskActive(t.status)),
            completed: all.filter((t) => !backgroundTaskActive(t.status)),
          };
        },
      ],
      ["thread/backgroundTasks/read", readTask],
      [
        "thread/backgroundTasks/cancel",
        async (p) => {
          if ((await records(p)).some((task) => task.processId === p.taskId))
            await stopTask(p.threadId, p.taskId);
          return {};
        },
      ],
    ]),
  };
}
