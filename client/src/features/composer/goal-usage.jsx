import React from "react";

export function GoalUsage({ goal }) {
  const incomplete = ["missing", "partial"].includes(goal.usageStatus);
  const recorded =
    Number.isFinite(goal.tokensUsed) && (!incomplete || goal.tokensUsed > 0)
      ? goal.tokensUsed.toLocaleString()
      : "—";
  return (
    <>
      <span className="goal-usage-number">已用 {recorded}</span>
      {" · "}
      <span className="goal-usage-number">
        剩余{" "}
        {incomplete
          ? "—"
          : goal.tokenBudget == null
            ? "不限"
            : Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()}
      </span>
      {incomplete && (
        <span role="status">
          {" "}
          ·{" "}
          {goal.usageStatus === "partial" ? "用量日志缺少字段" : "用量日志缺失"}
          {goal.status === "active" ? "，自动执行已停止" : ""}
        </span>
      )}
    </>
  );
}
