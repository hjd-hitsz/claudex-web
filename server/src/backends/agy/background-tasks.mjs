import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { readTaskLog } from "../../../../packages/background-terminal/log.mjs";
import { backgroundTaskActive } from "../../../../shared/background-task-state.mjs";
import { agyPage } from "./session-store.mjs";

// ACP v1 session/cancel addresses a prompt turn. Managed jobs retain their
// executor-owned background_cancel channel; native history supplies native facts.
export const agyNativeStopReason =
  "此原生任务仅有整轮取消（ACP session/cancel），无法单独停止";

export function createAgyBackgroundTasks({ store, sessions, managed }) {
  async function records(threadId) {
    const freshness = await sessions.native.refresh(threadId);
    const session = store.session(await store.read(), threadId);
    return Object.values(session.nativeTasks || {}).map((task) => ({
      ...task,
      status:
        freshness?.status &&
        freshness.status !== "ready" &&
        backgroundTaskActive(task.status)
          ? "unknown"
          : task.status,
      stateReason: freshness?.error,
      backendId: "agy",
      source: "native",
      startedAt: task.startedAt ? task.startedAt * 1000 : undefined,
      completedAt: task.completedAt ? task.completedAt * 1000 : undefined,
      canStop: false,
      stopReason: agyNativeStopReason,
      ...(task.kind === "subagent" && {
        owner: {
          kind: "agent",
          id: task.nativeSubagentId || task.id,
          label: task.title,
        },
      }),
      cwd: session.cwd,
    }));
  }
  async function snapshot(p) {
    const results = await Promise.allSettled([
      records(p.threadId).then((all) => ({
        tasks: all.filter((t) => backgroundTaskActive(t.status)),
        completed: all.filter((t) => !backgroundTaskActive(t.status)),
      })),
      managed
        ? managed.get("thread/backgroundTasks/list")(p)
        : Promise.resolve({ tasks: [] }),
    ]);
    const all = results
      .filter((r) => r.status === "fulfilled")
      .map((r) => r.value);
    if (!all.length) throw results[0].reason;
    const tasks = all.flatMap((s) => s.tasks || []),
      completed = all.flatMap((s) => s.completed || []);
    const errors = results.flatMap((r) =>
      r.status === "rejected"
        ? [r.reason.message]
        : r.value.error
          ? [r.value.error]
          : [],
    );
    return {
      tasks,
      completed,
      ...(errors.length && {
        status: tasks.length || completed.length ? "partial" : "failed",
        error: errors.join("；"),
      }),
    };
  }
  async function owned(p) {
    const list = await snapshot(p);
    const matches = [...list.tasks, ...list.completed].filter(
      (t) => t.id === p.taskId || t.nativeToolCallId === p.taskId,
    );
    if (matches.length > 1) throw new Error("后台任务标识重复，请核对所属任务");
    if (!matches.length)
      throw new Error(list.error || "该对话中没有此后台任务");
    return matches[0];
  }
  async function stop(p) {
    const task = await owned(p);
    if (task.source === "managed")
      return managed.get("thread/backgroundTasks/cancel")(p);
    if (!backgroundTaskActive(task.status)) return {};
    throw new Error(task.stopReason);
  }
  return new Map([
    ["thread/backgroundTasks/list", snapshot],
    [
      "thread/backgroundTasks/read",
      async (p) => {
        const task = await owned(p);
        if (task.source === "managed")
          return managed.get("thread/backgroundTasks/read")(p);
        const path = task.logPath?.startsWith("file:")
          ? fileURLToPath(task.logPath)
          : task.logPath;
        if (!path || !isAbsolute(path))
          throw new Error("原生任务尚未提供日志位置，请刷新重试");
        try {
          const log = await readTaskLog(
            path,
            p.logOffset,
            8192,
            p.logCursor === true
              ? { identity: p.logIdentity, revision: p.logRevision }
              : undefined,
          );
          return { ...task, ...log, logPath: path, truncated: log.offset > 0 };
        } catch (error) {
          if (error.code === "ENOENT")
            return { ...task, output: "", logPath: undefined };
          throw error;
        }
      },
    ],
    ["thread/backgroundTasks/cancel", stop],
    [
      "thread/backgroundTerminals/list",
      async (p) =>
        agyPage(
          (await snapshot(p)).tasks.map((t) => ({ ...t, processId: t.id })),
          p,
        ),
    ],
    [
      "thread/backgroundTerminals/clean",
      async (p) => {
        const list = await snapshot(p);
        const results = await Promise.allSettled(
          list.tasks.map((task) => stop({ ...p, taskId: task.id })),
        );
        const errors = results
          .filter((r) => r.status === "rejected")
          .map((r) => r.reason.message);
        if (list.error) errors.push(list.error);
        if (errors.length) throw new Error([...new Set(errors)].join("；"));
        return {};
      },
    ],
  ]);
}
