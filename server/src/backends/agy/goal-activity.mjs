import { backgroundTaskActive } from "../../../../shared/background-task-state.mjs";

// The store maintains this derived set when session state changes. Timer ticks
// reuse it without reading the runtime document or traversing historical runs.
export function createGoalActivityIndex() {
  let sessions;
  const metrics = { sessionVisits: 0, runVisits: 0 };
  function update(id, s) {
    metrics.sessionVisits++;
    sessions.delete(id);
    if (!s?.goal || s.deleted || s.archived) return;
    let pending = s.goal.status === "active";
    if (!pending) {
      for (const id in s.goalRuns ?? {}) {
        const run = s.goalRuns[id];
        metrics.runVisits++;
        if (run.submittedAt && !run.settledAt) {
          pending = true;
          break;
        }
      }
    }
    if (
      pending ||
      [
        ...Object.values(s.nativeTasks ?? {}),
        ...Object.values(s.goalBackgroundTasks ?? {}),
      ].some(
        (task) =>
          backgroundTaskActive(task.status) &&
          (task.goalId === s.goal.id ||
            s.goalRuns?.[task.originTurnId]?.goalId === s.goal.id),
      )
    )
      sessions.set(id, s);
  }
  return {
    metrics,
    invalidate() {
      sessions = undefined;
    },
    get: () => sessions && [...sessions.values()],
    seed(data) {
      sessions = new Map();
      for (const [id, s] of Object.entries(data.sessions)) update(id, s);
    },
    update(data, ids) {
      for (const id of ids) update(id, data.sessions[id]);
    },
  };
}

export async function readGoalActivities(store) {
  return store.goalSessions
    ? store.goalSessions()
    : Object.values((await store.read()).sessions);
}
