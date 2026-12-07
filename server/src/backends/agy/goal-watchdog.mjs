import { readGoalActivities } from "./goal-activity.mjs";
import { collectGoalEvidence } from "./goal-evidence.mjs";

// Receipts are checked against completed model/tool records, independently of
// which hook arrived last. Model latency alone never counts as lost progress.
export function goalReceiptGap(run, evidence, receipt) {
  if (!receipt?.seen) return true;
  for (const e of evidence.evidence) {
    const calls = e.calls.filter(
      (c) =>
        c.step > run.bindings[e.nativeId]?.start &&
        c.step <= (run.bindings[e.nativeId]?.end ?? Infinity) &&
        c.source === "transcript",
    );
    const counts = receipt.events?.[e.nativeId] ?? {};
    if (
      calls.length > (counts.PreInvocation ?? 0) ||
      calls.length > (counts.PostInvocation ?? 0) ||
      calls.reduce((n, c) => n + (c.tools?.length ?? 0), 0) >
        (counts.PreToolUse ?? 0)
    )
      return true;
  }
  return false;
}

export function createGoalWatchdog({
  store,
  sessions,
  receipts,
  accounting,
  flush,
  block,
  now,
  hookDeadlineMs,
  clock = Date.now,
}) {
  return async function check() {
    const activities = new Map(sessions().active);
    for (const s of await readGoalActivities(store)) {
      const runId = s.goal?.execution.runId;
      if (
        !runId ||
        s.goal.status !== "active" ||
        activities.has(s.id) ||
        !sessions().native.busy?.(s.id)
      )
        continue;
      activities.set(s.id, { goalRunId: runId });
      if (!receipts.has(runId))
        receipts.set(
          runId,
          s.goalRuns?.[runId]?.hookReceipt ?? {
            seen: false,
            firstDue: clock() + hookDeadlineMs,
          },
        );
    }
    for (const [id, activity] of activities) {
      const r = receipts.get(activity.goalRunId);
      if (!r) continue;
      if (!r.seen && clock() > r.firstDue) {
        await block(
          id,
          "hookUnavailable",
          "目标 hook 等待超时，已取消原生请求。",
        );
        continue;
      }
      const s = await flush(id),
        run = s.goalRuns?.[activity.goalRunId];
      if (!run) continue;
      const evidence = collectGoalEvidence(run, accounting.read);
      // Persisted bindings discovered during this pass also define child ranges.
      const boundRun = { ...run, bindings: evidence.bindings };
      if (goalReceiptGap(boundRun, evidence, r)) r.gapSince ??= clock();
      else delete r.gapSince;
      if (r.gapSince != null && clock() - r.gapSince > hookDeadlineMs)
        await block(
          id,
          "hookUnavailable",
          "原生模型或工具记录缺少目标 hook 回执，已取消执行。",
        );
      if (
        r.seen &&
        evidence.evidence.some(
          (e) =>
            e.status !== "ready" &&
            (!run.bindings[e.nativeId]?.awaitingFirstInvocation ||
              now() - run.bindings[e.nativeId].boundAt > hookDeadlineMs / 1000),
        )
      )
        await block(
          id,
          "accountingUnavailable",
          "目标原生计量日志缺失或格式无效，已取消执行。",
        );
    }
  };
}
