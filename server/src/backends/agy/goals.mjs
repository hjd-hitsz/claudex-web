import { nowSeconds } from "./session-store.mjs";
import { readNativeGoalState } from "./goal-native.mjs";
import {
  cleanupError,
  commitGoal,
  editGoal,
  goalExecutionStates,
  goalStatuses,
  newGoal,
} from "./goal-model.mjs";

export function createAgyGoals({
  store,
  emit,
  interrupt = () => {},
  readNative = readNativeGoalState,
  now = nowSeconds,
  accounting,
  changed: onChanged = () => {},
}) {
  const snapshot = (s) => ({
    goal: s.goal ?? null,
    revision: s.goalRevision ?? s.goal?.revision ?? 0,
    nativeGoalCleanupRequired: Boolean(s.nativeGoalCleanupRequired),
  });
  function publish(threadId, result) {
    emit({
      method: result.goal ? "thread/goal/updated" : "thread/goal/cleared",
      params: { threadId, ...result },
    });
  }
  async function inspect(threadId) {
    let rebound = false;
    const initial = store.session(await store.read(), threadId);
    const binding =
      initial.goal &&
      initial.goal.nativeBinding.nativeId !== (initial.nativeId ?? null)
        ? await store.change((data) => {
            const current = store.session(data, threadId),
              goal = current.goal;
            if (
              goal &&
              goal.nativeBinding.nativeId !== (current.nativeId ?? null)
            ) {
              const next = structuredClone(goal);
              next.nativeBinding = {
                nativeId: current.nativeId ?? null,
                generation: goal.nativeBinding.generation + 1,
              };
              next.execution = {
                ...next.execution,
                state: next.status === "active" ? "recovering" : "idle",
                runId: null,
              };
              rebound = commitGoal(
                current,
                next,
                now(),
                "nativeBindingChanged",
              );
            }
            return snapshot(current);
          })
        : null;
    if (rebound) publish(threadId, binding);
    const s = store.session(await store.read(), threadId);
    if (!s.nativeId) return;
    const native = await readNative(s.nativeId);
    if (!native) return;
    let changed = false;
    const result = await store.change((data) => {
      const current = store.session(data, threadId);
      if (current.nativeId !== s.nativeId) return snapshot(current);
      if (native.retired) {
        const cleanup =
          current.nativeGoalCleanup ??
          (current.nativeGoalCleanupRequired &&
            current.goal?.nativeBinding.nativeId === s.nativeId && {
              nativeId: s.nativeId,
              generation: current.goal.nativeBinding.generation,
              inputStep: native.inputStep,
            });
        if (
          cleanup?.nativeId === s.nativeId &&
          cleanup.generation ===
            (current.goal?.nativeBinding.generation ?? cleanup.generation) &&
          cleanup.inputStep === native.inputStep &&
          native.terminalStep > native.inputStep
        ) {
          current.nativeGoalCleanupRequired = false;
          current.nativeGoalCleanup = {
            ...cleanup,
            terminalStep: native.terminalStep,
            resolvedAt: now(),
          };
          if (current.goal?.error?.code === "nativeGoalCleanupRequired") {
            const goal = structuredClone(current.goal);
            goal.status = "paused";
            goal.error = null;
            changed = commitGoal(current, goal, now(), "nativeGoalRetired");
          }
        }
        return snapshot(current);
      }
      current.nativeGoalCleanupRequired = true;
      if (
        current.goal?.error?.code !== "nativeGoalCleanupRequired" &&
        (current.goal || !current.goalRevision)
      ) {
        const goal = structuredClone(
          current.goal ?? newGoal(current, native.objective, now()),
        );
        if (goal.status !== "complete") {
          goal.status = "blocked";
          goal.error = cleanupError();
          goal.execution = { state: "idle", runId: null, trigger: "goal" };
          changed = commitGoal(current, goal, now(), "nativeGoalDetected");
        }
      }
      current.nativeGoalCleanup = {
        nativeId: s.nativeId,
        generation: current.goal?.nativeBinding.generation ?? 1,
        inputStep: native.inputStep,
      };
      return snapshot(current);
    });
    if (changed) publish(threadId, result);
  }
  async function get({ threadId }) {
    await inspect(threadId);
    return snapshot(store.session(await store.read(), threadId));
  }
  async function mutate(params, clear = false) {
    if (params.origin !== "user") throw new Error("目标修改须来自用户操作");
    if (
      !Number.isSafeInteger(params.expectedRevision) ||
      params.expectedRevision < 0
    )
      throw new Error("目标修改须携带 expectedRevision");
    if (
      params.mutationId != null &&
      (typeof params.mutationId !== "string" || params.mutationId.length > 100)
    )
      throw new Error("目标 mutationId 无效");
    await inspect(params.threadId);
    const observations = await accounting?.collect(params.threadId);
    let changed = false;
    let cancelledRun;
    const signature = JSON.stringify({
      clear,
      objective: params.objective,
      status: params.status,
      tokenBudget: params.tokenBudget,
      replace: params.replace,
      expectedRevision: params.expectedRevision,
      expectedGoalId: params.expectedGoalId,
    });
    const result = await store.change((data) => {
      const s = store.session(data, params.threadId);
      const receipt = s.goalMutations?.[params.mutationId];
      if (receipt) {
        if (receipt.signature !== signature)
          throw new Error("目标 mutationId 已用于其他变更");
        // Replays acknowledge the mutation while returning today's projection.
        return { ...snapshot(s), replayed: true };
      }
      if (
        params.expectedRevision !== (s.goalRevision ?? s.goal?.revision ?? 0) ||
        (params.expectedGoalId !== undefined &&
          params.expectedGoalId !== (s.goal?.id ?? null))
      )
        return {
          ...snapshot(s),
          conflict: true,
          error: {
            code: "goalRevisionConflict",
            message: "目标已在另一页面更新，草稿已保留，请核对当前目标后保存。",
          },
        };
      if (observations) accounting.apply(data, s, observations);
      const goal = clear ? null : editGoal(s, params, now());
      if (goal?.id !== s.goal?.id)
        for (const result of Object.values(s.goalBackgroundResults ?? {}))
          if (!result.consumedAt && result.goalId !== goal?.id)
            result.archivedAt ??= now();
      cancelledRun = s.goal?.execution?.runId;
      changed = commitGoal(
        s,
        goal,
        now(),
        clear ? "clear" : params.replace ? "replace" : "user",
      );
      if (changed && cancelledRun) {
        const run = s.goalRuns?.[cancelledRun];
        if (run) run.revokedAt = now();
      }
      if (params.mutationId)
        (s.goalMutations ??= {})[params.mutationId] = {
          signature,
          revision: s.goalRevision ?? 0,
        };
      return snapshot(s);
    });
    if (changed) {
      publish(params.threadId, result);
      if (cancelledRun) await interrupt(params.threadId, cancelledRun);
      onChanged();
    }
    return result;
  }

  // Execution owners supply explicit bindings. User RPC never accepts runtime facts.
  async function project(threadId, event) {
    let changed = false;
    const result = await store.change((data) => {
      const s = store.session(data, threadId),
        g = s.goal;
      if (
        !g ||
        g.id !== event.goalId ||
        (s.nativeId ?? null) !== event.nativeBinding?.nativeId ||
        g.revision !== event.expectedRevision ||
        g.nativeBinding.nativeId !== event.nativeBinding?.nativeId ||
        g.nativeBinding.generation !== event.nativeBinding?.generation ||
        (g.execution.runId && event.runId !== g.execution.runId)
      )
        return { ...snapshot(s), ignored: true };
      if (event.status && !goalStatuses.has(event.status))
        throw new Error("无效的目标状态");
      if (event.execution && !goalExecutionStates.has(event.execution))
        throw new Error("无效的目标执行状态");
      const goal = structuredClone(g);
      if (event.error) {
        goal.execution.lastError = {
          ...event.error,
          runId: event.runId,
          at: now(),
        };
        if (g.status === "active") {
          goal.status = "blocked";
          goal.error = {
            code: "executionFailed",
            retryable: true,
            ...event.error,
          };
        }
      } else if (g.status === "active" && event.status) {
        goal.status = event.status;
        goal.error = null;
        if (event.status === "complete")
          goal.completion = {
            runId: event.runId,
            evidence: event.evidence ?? null,
            at: now(),
          };
      }
      if (event.execution) goal.execution.state = event.execution;
      if (event.runId) goal.execution.runId = event.runId;
      if (goal.status !== "active") goal.execution.state = "idle";
      if (
        goal.status === "active" &&
        goal.tokenBudget !== null &&
        goal.tokensUsed >= goal.tokenBudget
      )
        ((goal.status = "budgetLimited"), (goal.execution.state = "idle"));
      if (event.runId)
        (s.goalRuns ??= {})[event.runId] = {
          ...s.goalRuns?.[event.runId],
          goalId: g.id,
          goalRevision: g.revision,
          nativeBinding: g.nativeBinding,
          updatedAt: now(),
          execution: structuredClone(goal.execution),
        };
      changed = commitGoal(s, goal, now(), "execution");
      return snapshot(s);
    });
    if (changed) publish(threadId, result);
    return result;
  }
  async function recover() {
    const updates = await store.change((data) => {
      const updates = [];
      for (const s of Object.values(data.sessions)) {
        if (!s.goal || s.deleted) continue;
        const goal = structuredClone(s.goal);
        // Retire the former release gate without submitting work on upgrade.
        if (goal.error?.code === "budgetUnverified") {
          goal.status = "paused";
          goal.error = null;
          goal.execution = { ...goal.execution, state: "idle", runId: null };
          if (commitGoal(s, goal, now(), "budgetGateRetired"))
            updates.push([s.id, snapshot(s)]);
          continue;
        }
        if (goal.status === "active") {
          goal.execution.state = "recovering";
          if (commitGoal(s, goal, now(), "workerRecovery"))
            updates.push([s.id, snapshot(s)]);
        }
      }
      return updates;
    });
    for (const [id, result] of updates) publish(id, result);
  }
  return {
    get,
    set: (p) => mutate(p),
    clear: (p) => mutate(p, true),
    project,
    recover,
    handlers: new Map([
      ["thread/goal/get", get],
      ["thread/goal/set", (p) => mutate(p)],
      ["thread/goal/clear", (p) => mutate(p, true)],
    ]),
  };
}
