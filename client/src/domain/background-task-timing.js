import { backgroundTaskStatus } from "../../../shared/background-task-state.mjs";
import { formatElapsed } from "./turn-timing.js";

// Public background timestamps are Unix milliseconds. A seconds epoch falls
// before 2000 when interpreted as milliseconds and stays unverified here.
export function backgroundTimestamp(value, now = Date.now()) {
  return Number.isFinite(value) && value >= Date.UTC(2000, 0, 1) && value <= now
    ? value
    : null;
}

export function backgroundElapsedMs(task, now = Date.now()) {
  const start = backgroundTimestamp(task?.startedAt, now);
  if (
    start === null ||
    ["unknown", "orphaned", "interrupted"].includes(
      backgroundTaskStatus(task.status),
    )
  )
    return null;
  const running = ["starting", "running"].includes(
    backgroundTaskStatus(task.status),
  );
  const end = running ? now : backgroundTimestamp(task.completedAt, now);
  return end === null || end < start ? null : end - start;
}

export function formatBackgroundElapsed(milliseconds) {
  const days = Math.floor(milliseconds / 86400000);
  return days
    ? `${days}天${formatElapsed(milliseconds % 86400000)}`
    : formatElapsed(milliseconds);
}

export const backgroundExitCode = (value) =>
  Number.isSafeInteger(value) ? value : null;
