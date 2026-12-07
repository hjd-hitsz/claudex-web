export function projectNativeExecutionState(records, active) {
  const nativeTasks = Object.fromEntries(
    Object.values(records).flatMap((s) =>
      Object.values(s.nativeTasks || {})
        .filter((t) => ["running", "starting", "unknown"].includes(t.status))
        .map((t) => [t.id, t]),
    ),
  );
  const automatic = Object.fromEntries(
    Object.values(records).flatMap((s) =>
      s.nativeExecution?.status === "syncing"
        ? [
            [
              s.id,
              s.turns.findLast((t) => t.automatic && t.status === "inProgress")
                ?.id || "native-sync:" + s.nativeId,
            ],
          ]
        : s.turns
            .filter((t) => t.automatic && t.status === "inProgress")
            .map((t) => [s.id, t.id]),
    ),
  );
  return {
    backgroundTasks: nativeTasks,
    executionStatuses: Object.fromEntries(
      Object.values(records)
        .filter((s) => s.nativeExecution?.status === "syncing")
        .map((s) => [
          s.id,
          {
            kind: "syncing",
            turnId: automatic[s.id],
            message: "同步执行状态",
          },
        ]),
    ),
    activeTurns: Object.fromEntries([
      ...Object.entries(automatic),
      ...[...active].map(([id, { turn }]) => [id, turn.id]),
    ]),
  };
}
