import { useMemo, useState } from "react";
import { backgroundCheckKey } from "../../domain/background-results.js";
import { refreshBackgroundResults, rpc } from "../../store.js";
import { useBackgroundPoll } from "./use-background-poll.js";

const empty = {
  tasks: [],
  completed: [],
  stopping: null,
  readError: "",
  stale: false,
  stopError: null,
};

export function useBackgroundTasks(threadId, enabled) {
  const scope = useMemo(
    () => ({ seen: new Set(), watched: new Set() }),
    [threadId],
  );
  const [snapshot, setSnapshot] = useState({ ...empty, scope });
  const state = snapshot.scope === scope ? snapshot : empty;
  if (snapshot.scope !== scope) setSnapshot({ ...empty, scope });

  function update(patch) {
    setSnapshot((previous) =>
      previous.scope === scope ? { ...previous, ...patch(previous) } : previous,
    );
  }

  useBackgroundPoll(
    Boolean(enabled && threadId && !state.stopping),
    1500,
    async (current) => {
      try {
        const {
          tasks,
          completed = [],
          checks = [],
          error,
          status,
        } = await rpc("thread/backgroundTasks/list", { threadId });
        if (!current()) return;
        update(({ stopError, tasks: previous }) => ({
          tasks: status === "failed" ? previous : tasks,
          stale: status === "failed" && previous.length > 0,
          completed,
          readError: error
            ? status === "failed" && previous.length
              ? error + "。当前显示上次读取的任务。"
              : error
            : "",
          stopError: tasks.some((task) => task.id === stopError?.id)
            ? stopError
            : null,
        }));
        for (const task of tasks) scope.watched.add(task.id);
        const pending = completed
          .filter(
            (task) =>
              !scope.seen.has(task.id) &&
              (scope.watched.has(task.id) ||
                Date.now() - task.completedAt < 300000),
          )
          .map((task) => task.id);
        for (const check of checks) {
          const key = backgroundCheckKey(check.id);
          if (!scope.seen.has(key) && Date.now() - check.deliveredAt < 300000)
            pending.push(key);
        }
        if (pending.length) {
          const found = await refreshBackgroundResults(threadId, pending);
          if (current())
            for (const id of found) {
              scope.seen.add(id);
              scope.watched.delete(id);
            }
        }
      } catch (failure) {
        if (current())
          update(({ tasks }) => ({
            readError: failure.message,
            stale: tasks.length > 0,
          }));
      }
    },
    scope,
  );

  async function stop(task) {
    update(() => ({ stopping: task.id, stopError: null }));
    try {
      await rpc("thread/backgroundTasks/cancel", { threadId, taskId: task.id });
      update(({ tasks }) => ({
        tasks: tasks.filter((entry) => entry.id !== task.id),
      }));
    } catch (failure) {
      update(() => ({ stopError: { id: task.id, message: failure.message } }));
    } finally {
      update(() => ({ stopping: null }));
    }
  }

  return {
    tasks: state.tasks,
    completed: state.completed,
    stopping: state.stopping,
    error: state.stopError?.message || state.readError,
    stale: state.stale,
    stop,
  };
}
