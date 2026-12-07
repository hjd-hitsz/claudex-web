import { hasBackendWork } from "../../../shared/backend-activity.mjs";

// Metadata with unknown status is diagnostic evidence, not an update lock.
// A live process remains owned by its executor while the control service changes.
export function protectedWork(
  state = {},
  alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  },
) {
  const backgroundTasks = Object.fromEntries(
    Object.entries(state.backgroundTasks || {}).filter(([, task]) => {
      const status = typeof task === "string" ? task : task.status;
      const pid = task?.pid || task?.process?.pid;
      if (
        [
          "completed",
          "failed",
          "cancelled",
          "interrupted",
          "orphaned",
        ].includes(status)
      )
        return false;
      if (Number.isInteger(pid)) return alive(pid);
      return status !== "unknown";
    }),
  );
  return hasBackendWork({ ...state, backgroundTasks });
}
