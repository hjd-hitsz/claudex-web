import React, { useContext } from "react";
import {
  deliveryCardPreviewLimit,
  deliverySnippet,
} from "../../../../shared/delivery-summary.mjs";
import {
  backgroundNoticeResults,
  isBackgroundCheck,
} from "../../domain/background-results.js";
import {
  backgroundElapsedMs,
  backgroundExitCode,
  formatBackgroundElapsed,
} from "../../domain/background-task-timing.js";
import { BackgroundTasks } from "../background-tasks/background-task-provider.jsx";
import { DeliverySummary } from "./delivery-summary.jsx";
import { set } from "../../store.js";
import { backgroundTaskLabels } from "../../../../shared/background-task-state.mjs";

const jobStatuses = {
  running: "检查时仍在运行",
  succeeded: "已完成",
  failed: "执行失败",
  timed_out: "已超时",
  cancelled: "已停止",
  interrupted: "已中断",
};

export function BackgroundTaskReceipt({ items, threadId, turnId }) {
  const { completed = [] } = useContext(BackgroundTasks);
  const cards = items.flatMap((item) =>
    backgroundNoticeResults(item).map((result) => {
      const { job_id: id, title, status } = result;
      const exitCode = backgroundExitCode(result.exit_code);
      const job = threadId && completed.find((task) => task.id === id);
      const elapsed = isBackgroundCheck(item)
        ? result.running_for_ms
        : (result.duration_ms ?? (job ? backgroundElapsedMs(job) : null));
      const meta = [jobStatuses[status] || status];
      if (Number.isFinite(elapsed) && elapsed >= 0)
        meta.push(formatBackgroundElapsed(elapsed));
      if (exitCode != null) meta.push(`退出码 ${exitCode}`);
      return (
        <DeliverySummary
          key={`${item.id}:${id}`}
          source="background"
          title={title || "后台终端"}
          status={meta.filter(Boolean)}
          preview={deliverySnippet(
            result.output_tail,
            deliveryCardPreviewLimit,
          )}
          action="查看输出"
          onOpen={
            threadId &&
            (() =>
              set({
                contextOpen: true,
                panel: "background-task",
                panelBackgroundTask: { id, threadId, title, status },
              }))
          }
        />
      );
    }),
  );
  for (const task of completed.filter(
    (task) => task.source === "native" && task.originTurnId === turnId,
  )) {
    cards.push(
      <DeliverySummary
        key={`native:${task.threadId}:${task.id}`}
        source="background"
        title={task.title || "后台终端"}
        status={[backgroundTaskLabels[task.status] || task.status]}
        preview={
          task.summary
            ? deliverySnippet(task.summary, deliveryCardPreviewLimit)
            : undefined
        }
        action="查看输出"
        onOpen={
          threadId &&
          (() =>
            set({
              contextOpen: true,
              panel: "background-task",
              panelBackgroundTask: { ...task, rootThreadId: threadId },
            }))
        }
      />,
    );
  }
  return cards.length ? (
    <div className="background-completion-receipt">{cards}</div>
  ) : null;
}
