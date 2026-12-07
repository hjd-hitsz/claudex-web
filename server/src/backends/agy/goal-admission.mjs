import { readGoalActivities } from "./goal-activity.mjs";
import { randomUUID } from "node:crypto";
import { commitGoal } from "./goal-model.mjs";
import { renderPrompt } from "../../prompts.mjs";
import { backgroundTaskActive } from "../../../../shared/background-task-state.mjs";
import { readNativeExecution } from "./tmp_function/native-execution.mjs";
import { goalNativeIdle } from "./goal-native.mjs";

export function goalBackground(data, s) {
  const tasks = [
    ...Object.values(s.nativeTasks ?? {}),
    ...Object.values(s.goalBackgroundTasks ?? {}),
  ].filter((t) =>
    t.goalId
      ? t.goalId === s.goal?.id
      : t.originTurnId && s.goalRuns?.[t.originTurnId]?.goalId === s.goal?.id,
  );
  return {
    pending: tasks.filter(
      (t) =>
        backgroundTaskActive(t.status) &&
        !(
          t.kind === "subagent" &&
          !t.nativeSubagentId &&
          s.turns.some((turn) =>
            turn.items.some(
              (item) =>
                item.id === t.nativeToolCallId && item.status === "failed",
            ),
          )
        ),
    ),
    completed: tasks.filter((t) => !backgroundTaskActive(t.status)),
  };
}

export async function recordGoalBackground(change, threadId, task) {
  if (!task?.id || !task.goalId || !task.status)
    throw new Error("目标后台事实缺少身份");
  await change(threadId, (_data, s) => {
    const previous = s.goalBackgroundTasks?.[task.id];
    const nativeBinding =
      previous?.nativeBinding ??
      task.nativeBinding ??
      (s.goal?.id === task.goalId ? s.goal.nativeBinding : undefined);
    (s.goalBackgroundTasks ??= {})[task.id] = {
      ...previous,
      source: "managed",
      ...structuredClone(task),
      ...(nativeBinding && { nativeBinding: structuredClone(nativeBinding) }),
    };
  });
}

// One admission owner handles user resume, managed completion, native completion
// and restart. A durable submitted intent is reconciled before another prompt.
export function createGoalAdmission({
  store,
  sessions,
  goals,
  flush,
  block,
  change,
  now,

  prompts,
  readExecution = readNativeExecution,
}) {
  let closed = false,
    busy = false,
    queued = false;
  let runningTick;
  function tick() {
    if (!runningTick)
      runningTick = runTick().finally(() => {
        runningTick = null;
      });
    return runningTick;
  }
  async function runTick() {
    if (closed || busy) return;
    busy = true;
    try {
      for (const initial of await readGoalActivities(store)) {
        if (!initial.goal || initial.deleted || initial.archived) continue;
        if (
          initial.goal.status !== "active" &&
          !sessions().busy(initial.id) &&
          !goalBackground(null, initial).pending.length &&
          !Object.values(initial.goalRuns ?? {}).some(
            (r) => r.submittedAt && !r.settledAt,
          )
        )
          continue;
        await goals.get({ threadId: initial.id });
        let s = await flush(initial.id);
        // Refresh task facts even while ACP is open; no extra prompt is admitted.
        if (s.nativeId) await sessions().native.refresh(s.id);
        const live = sessions().busy(s.id);
        const native = s.nativeId ? readExecution(s.nativeId) : null;
        s = await change(s.id, (data, current) => {
          const background = goalBackground(data, current);
          for (const [key, result] of Object.entries(
            current.goalBackgroundResults ?? {},
          )) {
            if (!result.nativeBinding) {
              const task = [
                ...Object.values(current.nativeTasks ?? {}),
                ...Object.values(current.goalBackgroundTasks ?? {}),
              ].find(
                (t) =>
                  t.id === result.taskId &&
                  t.goalId === result.goalId &&
                  t.nativeBinding,
              );
              const run = Object.values(current.goalRuns ?? {}).find(
                (r) => r.goalId === result.goalId && r.results?.includes(key),
              );
              const binding = task?.nativeBinding ?? run?.nativeBinding;
              if (binding) result.nativeBinding = structuredClone(binding);
            }
            if (result.goalId !== current.goal.id && !result.consumedAt)
              result.archivedAt ??= now();
          }
          for (const task of background.completed) {
            const key = JSON.stringify([
              task.id,
              task.completedAt ?? null,
              task.status,
            ]);
            (current.goalBackgroundResults ??= {})[key] ??= {
              taskId: task.id,
              status: task.status,
              title: task.title ?? task.command,
              result: task.result ?? task.summary ?? null,
              goalId: current.goal.id,
              nativeBinding:
                task.nativeBinding ??
                current.goalRuns?.[task.originTurnId]?.nativeBinding,
            };
          }
          if (!live && current.nativeExecution?.status !== "syncing") {
            if (
              native?.status === "ready" &&
              (native.fullyIdle || goalNativeIdle(native, current))
            ) {
              for (const run of Object.values(current.goalRuns ?? {})) {
                if (!run.submittedAt || run.settledAt) continue;
                if (run.nativeBinding?.nativeId !== current.nativeId) continue;
                const turn = current.turns.find(
                  (t) => current.goalRuns[t.id] === run,
                );
                const binding = turn?.nativeExecution;
                if (
                  !binding?.bindingEvidence ||
                  !native.steps?.some(
                    (step) =>
                      step.type === 14 &&
                      step.index === binding.startIndex &&
                      step.runId === binding.runId &&
                      step.trajectoryId === binding.trajectoryId,
                  )
                )
                  continue;
                if (turn.status === "inProgress") continue;
                run.settledAt = now();
                run.recovered = true;
                run.recoveryEvidence = structuredClone(binding);
              }
            }
          }
          if (current.goal.status === "active" && background.pending.length) {
            const g = structuredClone(current.goal);
            g.execution.state = "waitingBackground";
            commitGoal(current, g, now(), "waitingBackground");
          }
        });
        if (live || s.goal.status !== "active") continue;
        if (
          native &&
          (native.status !== "ready" ||
            (!native.fullyIdle && !goalNativeIdle(native, s)))
        )
          continue;
        if (
          s.nativeExecution?.status === "syncing" ||
          goalBackground(await store.read(), s).pending.length
        )
          continue;
        if (s.goal.usageStatus !== "ready") continue;
        const unfinished = Object.values(s.goalRuns ?? {}).some(
          (r) => r.submittedAt && !r.settledAt && !r.revokedAt,
        );
        if (unfinished) continue;
        const runId = randomUUID();
        let admitted = false;
        s = await change(s.id, (_data, current) => {
          const g = current.goal;
          if (
            g.status !== "active" ||
            g.revision !== s.goal.revision ||
            sessions().busy(s.id)
          )
            return;
          const next = structuredClone(g);
          next.execution = { state: "queued", runId, trigger: "goal" };
          const results = Object.entries(
            current.goalBackgroundResults ?? {},
          ).filter(
            ([, r]) =>
              !r.consumedAt &&
              !r.archivedAt &&
              r.goalId === g.id &&
              r.nativeBinding?.nativeId === g.nativeBinding.nativeId &&
              r.nativeBinding?.generation === g.nativeBinding.generation,
          );
          (current.goalRuns ??= {})[runId] = {
            goalId: g.id,
            goalRevision: g.revision,
            nativeBinding: g.nativeBinding,
            intentAt: now(),
            results: results.map(([key]) => key),
          };
          commitGoal(current, next, now(), "admission");
          admitted = true;
        });
        if (!admitted || closed) continue;
        const results = s.goalRuns[runId].results.map(
          (key) => s.goalBackgroundResults[key],
        );
        const blocks = [
          ...(results.length
            ? [
                {
                  type: "text",
                  text: renderPrompt(prompts("results"), {
                    results: JSON.stringify(results),
                  }),
                },
              ]
            : []),
          {
            type: "text",
            text: renderPrompt(prompts("audit"), {
              objective: s.goal.objective,
            }),
          },
        ];
        // prompt (not replace) preserves any native/user execution admitted first.
        sessions()
          .prompt(
            s,
            { id: runId, items: [], automatic: true },
            { goalRunId: runId },
            blocks,
          )
          .catch((error) => block(s.id, "executionFailed", error.message))
          .finally(wake);
      }
    } finally {
      busy = false;
    }
  }
  function wake() {
    if (closed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      tick().catch(() => {});
    });
  }
  async function recover() {
    // Restart and subsequent idle transitions use the same reconciliation path.
    await tick();
  }
  return {
    tick,
    wake,
    recover,
    close() {
      closed = true;
      return runningTick;
    },
  };
}
