import { nativeProcessesAlive } from "./process-ownership.mjs";
import { backgroundTaskActive } from "../../../../shared/background-task-state.mjs";

const awaitingTerminalTimeoutMs = 15000;

// Process identities prove liveness by PID, boot ID and start time. An absent
// recorded tree establishes interruption, without asserting a successful exit.
export function reconcileBackgroundTask(
  task,
  alive,
  controlled,
  now = Date.now(),
) {
  if (!backgroundTaskActive(task.status)) return task;
  if (
    task.reason === "awaiting_native_terminal" &&
    (!controlled ||
      (typeof task.awaitingTerminalAt === "number" &&
        now - task.awaitingTerminalAt >= awaitingTerminalTimeoutMs))
  )
    return {
      ...task,
      status: "stopped",
      completedAt: now,
    };
  if (alive === false)
    return {
      ...task,
      status: "interrupted",
      reason: "native_process_exit",
      completedAt: now,
    };
  if (!controlled && task.status !== "unknown")
    return {
      ...task,
      status: "unknown",
      reason: "native_task_control_unavailable",
    };
  return task;
}

// Unknown result evidence stays readable. Occupancy requires a live recorded
// process or a task control connection owned by this Worker, rather than age.
export async function reconcileBackgroundTasks(
  storage,
  hasControl = () => false,
) {
  const occupied = {};
  await storage.update(async (data) => {
    let sessions = data.sessions;
    for (const [id, session] of Object.entries(data.sessions)) {
      const entries = Object.entries(session.backgroundTasks || {});
      if (!entries.some(([, task]) => backgroundTaskActive(task.status)))
        continue;
      const alive = await nativeProcessesAlive(session);
      let tasks = session.backgroundTasks;
      for (const [key, previous] of entries) {
        const controlled = hasControl(id, key);
        const task = reconcileBackgroundTask(previous, alive, controlled);
        if (task !== previous) tasks = { ...tasks, [key]: task };
        if (backgroundTaskActive(task.status) && (alive === true || controlled))
          (occupied[id] ||= []).push(task);
      }
      if (tasks !== session.backgroundTasks)
        sessions = {
          ...sessions,
          [id]: { ...session, backgroundTasks: tasks },
        };
    }
    return sessions === data.sessions ? data : { ...data, sessions };
  });
  return occupied;
}
