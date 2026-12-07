export function createGoalReporter({ store, goals, goalBackground }) {
  return async function report(id, p, runId) {
    if (
      Object.keys(p ?? {}).some(
        (k) => !["goalId", "revision", "status", "evidence"].includes(k),
      ) ||
      !["complete", "blocked"].includes(p?.status) ||
      typeof p.evidence !== "string" ||
      !p.evidence.trim() ||
      p.evidence.length > 4000
    )
      throw new Error(
        "模型须报告 complete/blocked 及具体证据，恢复和预算由用户控制",
      );
    const s = store.session(await store.read(), id),
      g = s.goal;
    if (
      !g ||
      g.status !== "active" ||
      g.id !== p.goalId ||
      (g.revision !== p.revision &&
        !(
          Number.isSafeInteger(p.revision) &&
          s.goalHistory?.some(
            (h) => h.revision === p.revision && h.goal?.id === g.id,
          ) &&
          s.goalHistory
            .filter((h) => h.revision > p.revision)
            .every(
              (h) =>
                h.goal?.id === g.id &&
                ["accounting", "waitingBackground", "settled"].includes(
                  h.reason,
                ),
            )
        )) ||
      g.execution.runId !== runId ||
      s.goalRuns?.[runId]?.revokedAt
    )
      throw new Error("目标身份或修订已变化，请重新查询目标");
    if (
      p.status === "complete" &&
      goalBackground(await store.read(), s).pending.length
    )
      throw new Error("目标仍有后台依赖，需等待结果后确认完成");
    return goals.project(id, {
      goalId: g.id,
      expectedRevision: g.revision,
      nativeBinding: g.nativeBinding,
      runId,
      status: p.status,
      evidence: p.evidence,
      ...(p.status === "blocked" && {
        error: { code: "modelBlocked", message: p.evidence },
      }),
    });
  };
}
