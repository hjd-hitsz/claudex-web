import { legacyExecution } from "./legacy-states.mjs";

// Native coordinator APIs retain their established in-memory projection.
// Durable workflow records separate execution phase from the native request.
export function encodeRuntimeDocument(value) {
  return {
    ...value,
    tasks: Object.fromEntries(
      Object.entries(value.tasks ?? {}).map(([id, task]) => {
        const { status, ...record } = task;
        return [id, { ...record, executionPhase: legacyExecution(status) }];
      }),
    ),
  };
}

export function decodeRuntimeDocument(value) {
  return {
    ...value,
    tasks: Object.fromEntries(
      Object.entries(value.tasks ?? {}).map(([id, task]) => {
        if (!task.executionPhase) return [id, task];
        const status =
          task.executionPhase === "cancelled"
            ? "stopped_by_user"
            : task.executionPhase === "closed_unresolved"
              ? "unknown"
              : task.executionPhase === "running" && task.request
                ? "waiting"
                : task.executionPhase;
        const { executionPhase, ...record } = task;
        return [id, { ...record, status }];
      }),
    ),
  };
}
