import { randomUUID } from "node:crypto";

export const goalStatuses = new Set([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);
export const goalExecutionStates = new Set([
  "queued",
  "running",
  "waitingBackground",
  "recovering",
  "idle",
]);
export const goalAccountingModel = "uncached-input-plus-output-v1";
export const cleanupError = () => ({
  code: "nativeGoalCleanupRequired",
  message:
    "此会话的原生目标仍生效，普通消息已暂停。原生取消或完成记录同步后可恢复网页目标。",
  retryable: false,
});

export function newGoal(session, objective, now) {
  return {
    schemaVersion: 1,
    id: randomUUID(),
    revision: 0,
    objective,
    status: "active",
    origin: "user",
    tokenBudget: null,
    tokensUsed: 0,
    accountingModel: goalAccountingModel,
    usageStatus: "ready",
    timeUsedSeconds: 0,
    createdAt: now,
    updatedAt: now,
    nativeBinding: {
      nativeId: session.nativeId ?? null,
      generation: session.nativeExecution?.generation ?? 1,
    },
    execution: { state: "queued", runId: null, trigger: "goal" },
    error: null,
  };
}

export function editGoal(session, params, now) {
  const old = params.replace ? null : session.goal;
  const objective =
    params.objective === undefined
      ? old?.objective
      : typeof params.objective === "string"
        ? params.objective.trim()
        : "";
  if (!objective || objective.length > 4000)
    throw new Error("请填写 1～4000 个字符的目标完成条件");
  const tokenBudget =
    params.tokenBudget === undefined
      ? (old?.tokenBudget ?? null)
      : params.tokenBudget;
  if (
    tokenBudget !== null &&
    (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)
  )
    throw new Error("Token 总预算须为正整数");
  if (
    params.status !== undefined &&
    !["active", "paused"].includes(params.status)
  )
    throw new Error("用户可设置的目标状态为 active 或 paused");
  if (!old && params.objective === undefined) throw new Error("请填写目标");
  const goal = structuredClone(old ?? newGoal(session, objective, now));
  goal.objective = objective;
  goal.tokenBudget = tokenBudget;
  goal.status = params.status ?? goal.status;
  if (
    old?.status === "budgetLimited" &&
    tokenBudget !== old.tokenBudget &&
    (tokenBudget === null || tokenBudget > goal.tokensUsed)
  )
    goal.status = "active";
  if (goal.status === "active") {
    goal.error = null;
    if (session.nativeGoalCleanupRequired) {
      goal.status = "blocked";
      goal.error = cleanupError();
    } else if (tokenBudget !== null && goal.tokensUsed >= tokenBudget) {
      goal.status = "budgetLimited";
    } else if (tokenBudget !== null && goal.usageStatus !== "ready") {
      goal.status = "blocked";
      goal.error = {
        code: "accountingUnavailable",
        message: "用量读取失败，请恢复计量后重试。",
        retryable: true,
      };
    }
  }
  if (
    goal.status !== old?.status ||
    goal.objective !== old?.objective ||
    tokenBudget !== old?.tokenBudget
  ) {
    goal.execution = {
      ...goal.execution,
      state: goal.status === "active" ? "queued" : "idle",
      runId: null,
      trigger: "goal",
    };
  }
  if (goal.status !== "active") goal.execution.state = "idle";
  return goal;
}

// Revision snapshots, clear tombstones and accounting live in the same runtime document.
export function commitGoal(session, goal, now, reason) {
  const previous = session.goal;
  if (JSON.stringify(previous ?? null) === JSON.stringify(goal)) return false;
  const revision = (session.goalRevision ?? previous?.revision ?? 0) + 1;
  if (previous?.status === "active" && session.goalOpenedAt != null) {
    const elapsed = Math.max(0, now - session.goalOpenedAt);
    if (goal?.id === previous.id) goal.timeUsedSeconds += elapsed;
    else {
      const archive = structuredClone(previous);
      archive.timeUsedSeconds += elapsed;
      (session.goalHistory ??= []).push({
        revision,
        reason: "closedInterval",
        at: now,
        goal: archive,
      });
    }
  }
  if (goal) {
    goal.revision = revision;
    goal.updatedAt = now;
  }
  session.goalOpenedAt = goal?.status === "active" ? now : null;
  session.goalRevision = revision;
  session.goal = goal;
  (session.goalHistory ??= []).push({
    revision,
    reason,
    at: now,
    goal: structuredClone(goal),
  });
  return true;
}
