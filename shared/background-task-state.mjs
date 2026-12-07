// Public task views use milliseconds and preserve uncertainty until native evidence arrives.
export function backgroundTaskStatus(status, reason) {
  if (reason === "worker_restart") return "orphaned";
  return (
    {
      pending: "starting",
      succeeded: "completed",
      stopped: "cancelled",
      killed: "cancelled",
      timed_out: "failed",
      paused: "interrupted",
    }[status] ||
    (Object.hasOwn(backgroundTaskLabels, status) ? status : "unknown")
  );
}

export const backgroundTaskLabels = {
  starting: "启动中",
  running: "运行中",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已停止",
  interrupted: "已中断",
  orphaned: "已失联",
  unknown: "状态未知",
};

export const backgroundTaskActive = (status) =>
  ["starting", "running", "unknown"].includes(backgroundTaskStatus(status));

export const backgroundTaskTerminal = (status) => !backgroundTaskActive(status);
