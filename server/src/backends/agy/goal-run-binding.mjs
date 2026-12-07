// Native daemon continuations inherit only a verified explicit input boundary.
// An intervening ordinary or external input leaves the automatic turn unbound.
export function bindDaemonGoal(session, snapshot, boundary, turn, nativeId) {
  const input = snapshot.steps.findLast(
    (s) => s.type === 14 && s.index < boundary.index,
  );
  const origin =
    input &&
    session.turns.find(
      (t) =>
        t.nativeExecution?.runId === input.runId &&
        t.nativeExecution?.trajectoryId === input.trajectoryId,
    );
  const goalRun = origin && session.goalRuns?.[origin.id];
  if (
    goalRun &&
    goalRun.goalId === session.goal?.id &&
    !goalRun.revokedAt &&
    goalRun.nativeBinding.nativeId === nativeId &&
    goalRun.nativeBinding.generation === session.goal.nativeBinding.generation
  ) {
    turn.goalRunId = origin.id;
    turn.goalBindingEvidence = {
      inputIndex: input.index,
      originTurnId: origin.id,
      runId: input.runId,
      trajectoryId: input.trajectoryId,
    };
  }
}
