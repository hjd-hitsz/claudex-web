import { delegationThreadId } from "./delegation-history.mjs";
import { executorLabel } from "./executors.mjs";

const list = "thread/backgroundTasks/list";
const listConcurrency = 6;
export const delegationBackgroundMethods = new Set([
  list,
  "thread/backgroundTasks/read",
  "thread/backgroundTasks/cancel",
]);

async function mapSettled(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          results[index] = {
            status: "fulfilled",
            value: await fn(items[index]),
          };
        } catch (reason) {
          results[index] = { status: "rejected", reason };
        }
      }
    }),
  );
  return results;
}

export function createDelegationBackgroundTasks({
  store,
  executor,
  validateParent,
  resourceThreadId,
}) {
  async function request(task, method, params) {
    if (!task.executor) {
      if (method === list) return { tasks: [] };
      throw new Error("委派执行端尚未启动");
    }
    const entry = await executor.resolve(task);
    return executor.readHistory(entry, method, {
      ...params,
      threadId: task.executor.threadId,
    });
  }

  return {
    async request(method, params, belongs = () => true) {
      const state = await store.read();
      const task = state.tasks[params.threadId.slice("delegation/".length)];
      if (!task || !belongs(task)) throw new Error("找不到委派任务");
      validateParent?.(state, task.parentId);
      return request(task, method, params);
    },
    async list(parentId, belongs = () => true) {
      const state = await store.read();
      validateParent?.(state, parentId);
      const delegates = Object.values(state.tasks).filter(
        (task) => task.parentId === parentId && task.executor && belongs(task),
      );
      const snapshots = await mapSettled(
        delegates,
        listConcurrency,
        async (task) => {
          const threadId = resourceThreadId(task, delegationThreadId(task.id));
          const label =
            task.steps[0]?.taskSummary || executorLabel(task.target);
          const snapshot = await request(task, list, { includeRelated: true });
          return {
            error: snapshot.error,
            ...Object.fromEntries(
              ["tasks", "completed"].map((kind) => [
                kind,
                (snapshot[kind] || []).map((terminal) => ({
                  ...terminal,
                  ...(terminal.threadId && {
                    executionThreadId: terminal.threadId,
                  }),
                  threadId,
                  owner: {
                    kind: "delegation",
                    id: terminal.owner
                      ? `${task.id}/${terminal.owner.id}`
                      : task.id,
                    label,
                    ...(terminal.owner && {
                      agentLabel:
                        terminal.owner.label || terminal.owner.id.slice(0, 8),
                    }),
                  },
                })),
              ]),
            ),
          };
        },
      );
      const tasks = snapshots.flatMap((snapshot) =>
        snapshot.status === "fulfilled" ? snapshot.value.tasks : [],
      );
      const incomplete = snapshots.filter(
        (snapshot) => snapshot.status === "rejected" || snapshot.value.error,
      ).length;
      return {
        tasks,
        completed: snapshots.flatMap((s) =>
          s.status === "fulfilled" ? s.value.completed : [],
        ),
        ...(incomplete && {
          status: tasks.length ? "partial" : "failed",
          error: `无法完整读取 ${incomplete} 个委派执行端的后台终端`,
        }),
      };
    },
  };
}
