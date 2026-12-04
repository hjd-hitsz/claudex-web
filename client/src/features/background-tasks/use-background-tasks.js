import { useMemo, useState } from "react";
import { backgroundCheckKey } from "../../domain/background-results.js";
import {
  backgroundSnapshots,
  refreshBackgroundResults,
  rpc,
} from "../../store.js";
import { useBackgroundPoll } from "./use-background-poll.js";
import {
  backgroundTaskKey,
  backgroundTaskParams,
} from "./background-task-address.js";

const empty = {
  tasks: [],
  completed: [],
  stopping: null,
  readError: "",
  stale: false,
  stopError: null,
};

export function useBackgroundTasks(threadId, enabled) {
  const owner = backgroundSnapshots.scope(
    { threadId, includeRelated: true },
    "background-list",
  );
  const scope = useMemo(
    () => ({ seen: new Set(), watched: new Set() }),
    [threadId, owner],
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
          tasks: loaded,
          completed = [],
          checks = [],
          error,
          status,
        } = await backgroundSnapshots.list({
          threadId,
          includeRelated: true,
        });
        if (!current()) return;
        const tasks = loaded.map((task) => ({
          ...task,
          threadId: task.threadId ?? threadId,
        }));
        update(({ stopError, tasks: previous }) => ({
          tasks: status === "failed" ? previous : tasks,
          stale: status === "failed" && previous.length > 0,
          completed,
          readError: error
            ? status === "failed" && previous.length
              ? error + "。当前显示上次读取的任务。"
              : error
            : "",
          stopError: tasks.some(
            (task) => backgroundTaskKey(task) === stopError?.key,
          )
            ? stopError
            : null,
        }));
        for (const task of tasks)
          if (!task.owner && task.threadId === threadId)
            scope.watched.add(task.id);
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
    const key = backgroundTaskKey(task);
    update(() => ({ stopping: key, stopError: null }));
    try {
      await rpc("thread/backgroundTasks/cancel", backgroundTaskParams(task));
      update(({ tasks }) => ({
        tasks: tasks.filter((entry) => backgroundTaskKey(entry) !== key),
      }));
    } catch (failure) {
      update(() => ({ stopError: { key, message: failure.message } }));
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
