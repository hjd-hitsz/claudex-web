import { commitGoal } from "./goal-model.mjs";
import { collectGoalEvidence, readGoalEvidence } from "./goal-evidence.mjs";

export function createGoalAccounting({
  store,
  runtimeId,
  now,
  read = readGoalEvidence,
}) {
  async function collect(threadId) {
    const s = store.session(await store.read(), threadId);
    return Object.entries(s.goalRuns ?? {})
      .filter(
        ([, r]) =>
          r.bindings &&
          !r.accountingFinal &&
          (r.goalId === s.goal?.id || !r.settledAt || r.accountingIncomplete),
      )
      .map(([id, run]) => ({ id, ...collectGoalEvidence(run, read) }));
  }
  // Entries, run cursors and the current goal are committed by the caller's
  // single runtime-document transaction. A missing record contributes no number.
  function apply(data, s, observations) {
    const goal = s.goal && structuredClone(s.goal);
    let missing = false,
      delta = 0;
    for (const observation of observations) {
      const run = s.goalRuns?.[observation.id];
      if (!run) continue;
      let known = 0;
      let incomplete = false;
      for (const [id, binding] of Object.entries(observation.bindings))
        (run.bindings ??= {})[id] ??= binding;
      run.cursors ??= {};
      for (const result of observation.evidence) {
        const binding = run.bindings[result.nativeId];
        const quota = result.errors?.find(
          (e) =>
            e.step > binding.start &&
            e.step <= (binding.end ?? Infinity) &&
            /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXCEEDED)\b|Error 429\b/.test(
              e.message,
            ),
        );
        if (quota && goal?.id === run.goalId && goal.status === "active") {
          run.nativeQuotaError = { ...quota, nativeId: result.nativeId };
          goal.status = "usageLimited";
          goal.execution.state = "idle";
          goal.error = {
            code: "usageLimited",
            message: quota.message,
            retryable: true,
          };
        }
        let nativeKnown = 0;
        if (
          result.cursor < (run.cursors[result.nativeId] ?? -1) &&
          goal?.id === run.goalId
        )
          missing = true;
        if (
          result.status !== "ready" &&
          goal?.id === run.goalId &&
          !binding.awaitingFirstInvocation
        )
          missing = true;
        for (const call of result.calls) {
          if (call.step <= run.bindings[result.nativeId].start) continue;
          if (call.step > (run.bindings[result.nativeId].end ?? Infinity))
            continue;
          const key = JSON.stringify([
            runtimeId,
            result.nativeId,
            call.step,
            call.identity,
          ]);
          const previous = (data.goalUsageEntries ??= {})[key];
          if (previous && previous.goalId !== run.goalId) continue;
          if (call.completeness === "ready") {
            known++;
            nativeKnown++;
          } else if (goal?.id === run.goalId) missing = true;
          const entry = {
            runtimeId,
            nativeId: result.nativeId,
            step_index: call.step,
            modelCallIdentity: call.identity,
            goalId: run.goalId,
            goalRevision: run.goalRevision,
            runId: observation.id,
            generation: run.nativeBinding.generation,
            raw: call.raw,
            tokens: call.tokens,
            source: run.bindings[result.nativeId].source ?? call.source,
            completeness: call.completeness,
            version: previous?.version ?? 1,
            bookedAt: previous?.bookedAt ?? now(),
          };
          // A complete immutable native call is never charged twice on replay.
          if (previous?.completeness === "ready") continue;
          if (previous) entry.version++;
          data.goalUsageEntries[key] = entry;
          if (goal?.id === run.goalId && entry.tokens !== null)
            delta += entry.tokens - (previous?.tokens ?? 0);
        }
        run.cursors[result.nativeId] = Math.max(
          run.cursors[result.nativeId] ?? -1,
          result.cursor,
        );
        if (binding.requireUsage && !nativeKnown) {
          incomplete = true;
          if (goal?.id === run.goalId) missing = true;
        }
      }
      run.accountingIncomplete =
        incomplete ||
        (run.requireUsage && !known) ||
        observation.evidence.some(
          (e) =>
            e.status !== "ready" ||
            e.calls.some(
              (c) =>
                c.step > run.bindings[e.nativeId].start &&
                c.step <= (run.bindings[e.nativeId].end ?? Infinity) &&
                c.completeness !== "ready",
            ),
        );
      run.accountingFinal = Boolean(
        run.settledAt &&
        !run.accountingIncomplete &&
        Object.values(run.bindings).every((b) => b.end != null),
      );
      if (goal?.id === run.goalId && run.requireUsage && !known) missing = true;
    }
    if (!goal) return false;
    goal.tokensUsed += delta;
    goal.usageStatus = missing
      ? goal.tokensUsed
        ? "partial"
        : "missing"
      : "ready";
    if (goal.status === "active" && goal.tokenBudget !== null) {
      if (missing) {
        goal.status = "blocked";
        goal.error = {
          code: "accountingUnavailable",
          message: "用量读取失败，请恢复计量后重试。",
          retryable: true,
        };
      } else if (goal.tokensUsed >= goal.tokenBudget)
        goal.status = "budgetLimited";
      if (goal.status !== "active") goal.execution.state = "idle";
    }
    return commitGoal(s, goal, now(), "accounting");
  }
  return { collect, apply, read };
}

export function reconcileGoalUsage(data, runId, run, usage) {
  const calls = Object.values(data.goalUsageEntries ?? {}).filter(
    (e) =>
      e.runId === runId &&
      e.nativeId === (run.invocationNativeId ?? run.nativeBinding.nativeId),
  );
  const measured = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 };
  for (const entry of calls) {
    measured.inputTokens += entry.raw.input ?? 0;
    measured.outputTokens += entry.raw.output ?? 0;
    measured.cachedReadTokens += entry.raw.cache ?? 0;
  }
  const fields = Object.keys(measured).filter((key) =>
    Number.isSafeInteger(usage?.[key]),
  );
  run.reconciliation = {
    status: fields.length
      ? fields.every((key) => measured[key] === usage[key])
        ? "matched"
        : "mismatch"
      : "unavailable",
    transcript: measured,
    acp: usage ?? null,
  };
}
