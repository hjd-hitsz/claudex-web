import { commitGoal } from "./goal-model.mjs";

// Product compaction is goal work. Title generation stays outside this binding.
export function createGoalAuxiliary({
  store,
  flush,
  block,
  change,
  now,

  receipts,
  hookDeadlineMs,
}) {
  return async function bind(session, activity, nativeId) {
    const s = await flush(session.id),
      g = s.goal;
    if (g?.status !== "active") return;
    await change(s.id, (_data, current) => {
      if (current.goal?.id !== g.id || current.goal.status !== "active")
        throw new Error("目标执行已撤销");
      const goal = structuredClone(current.goal),
        runId = activity.turn.id;
      goal.execution = { state: "running", runId, trigger: "compaction" };
      (current.goalRuns ??= {})[runId] = {
        goalId: goal.id,
        goalRevision: goal.revision,
        nativeBinding: goal.nativeBinding,
        bindings: { [nativeId]: { start: -1, source: "compaction" } },
        invocationNativeId: nativeId,
        submittedAt: now(),
        execution: goal.execution,
      };
      commitGoal(current, goal, now(), "compaction");
      activity.goalRunId = runId;
    });
    receipts.set(activity.goalRunId, {
      seen: false,
      firstDue: Date.now() + hookDeadlineMs,
    });
  };
}
