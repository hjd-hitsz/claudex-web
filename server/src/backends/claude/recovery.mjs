import { nativeProcessesAlive } from "./process-ownership.mjs";

import { reconcileBackgroundTask } from "./background-task-reconciliation.mjs";

function recoverTask({ nativeProcess, nativeChildren, ...task }, alive) {
  // Older records copied session-wide process identities into every task.
  // Only the original SDK connection can establish task-level control.
  return ["running", "pending", "unknown"].includes(task.status)
    ? reconcileBackgroundTask(
        { ...task, status: "unknown", reason: "bridge_restart" },
        alive,
        false,
      )
    : task;
}

export async function recoverClaudeSessions(storage) {
  const resumable = [];
  await storage.update(async (data) => {
    const sessions = {};
    for (const [id, session] of Object.entries(data.sessions)) {
      const alive = await nativeProcessesAlive(session);
      sessions[id] = {
        ...session,
        active: null,
        backgroundTasks: Object.fromEntries(
          Object.entries(session.backgroundTasks || {}).map(([key, task]) => [
            key,
            recoverTask(task, alive),
          ]),
        ),
        goal:
          session.goal?.status === "active"
            ? { ...session.goal, status: "paused" }
            : session.goal,
        turns: Object.fromEntries(
          Object.entries(session.turns || {}).map(([key, turn]) => [
            key,
            turn.status === "inProgress"
              ? {
                  ...turn,
                  status: "interrupted",
                  completedAt: Date.now() / 1000,
                }
              : turn,
          ]),
        ),
        queue: [
          ...(session.active &&
          !session.active.automatic &&
          !session.active.peer
            ? [{ ...session.active, status: "uncertain" }]
            : []),
          ...(session.queue || []).map((entry) =>
            entry.peer ? entry : { ...entry, status: "uncertain" },
          ),
        ],
      };
      if (
        !alive &&
        sessions[id].queue[0]?.peer &&
        sessions[id].queue[0].status === "queued"
      )
        resumable.push(id);
    }
    return { ...data, sessions };
  });
  return resumable;
}
