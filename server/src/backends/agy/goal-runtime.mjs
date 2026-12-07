import { createGoalReporter } from "./goal-report.mjs";
import { readPromptSections, renderPrompt } from "../../prompts.mjs";
import { nowSeconds } from "./session-store.mjs";
import { commitGoal } from "./goal-model.mjs";
import {
  goalHookDecision,
  goalHookEvents,
  installGoalHooks,
  newHookToken,
} from "./goal-hooks.mjs";
import {
  collectGoalEvidence,
  discoverGoalChild,
  goalHookBinding,
} from "./goal-evidence.mjs";
import {
  createGoalAdmission,
  goalBackground,
  recordGoalBackground,
} from "./goal-admission.mjs";
import { createGoalAuxiliary } from "./goal-auxiliary.mjs";
import { reconcileGoalUsage } from "./goal-accounting.mjs";
import { createGoalWatchdog, goalReceiptGap } from "./goal-watchdog.mjs";

const prompts = readPromptSections("agy/goal.md");

export function createAgyGoalRuntime({
  store,
  goals,
  accounting,
  sessions,
  emit,
  now = nowSeconds,

  hookDeadlineMs = 10000,
}) {
  const token = newHookToken();
  const receipts = new Map();
  let closed = false;
  const publish = (id, s) =>
    emit({
      method: "thread/goal/updated",
      params: { threadId: id, goal: s.goal, revision: s.goalRevision },
    });
  async function change(id, fn) {
    let changed = false;
    const result = await store.change((data) => {
      const s = store.session(data, id);
      const before = JSON.stringify(s.goal);
      fn(data, s);
      changed = before !== JSON.stringify(s.goal);
      return structuredClone(s);
    });
    if (changed) publish(id, result);
    return result;
  }
  async function flush(id) {
    const observations = await accounting.collect(id);
    const s = await change(id, (data, s) =>
      accounting.apply(data, s, observations),
    );
    if (
      s.goal?.status === "usageLimited" &&
      sessions().active.get(id)?.goalRunId
    )
      (sessions().cancelGoal ?? sessions().interrupt)(id);
    return s;
  }
  async function block(id, code, message) {
    const s = await change(id, (_data, s) => {
      if (!["active", "budgetLimited"].includes(s.goal?.status)) return;
      const goal = structuredClone(s.goal);
      goal.status = "blocked";
      goal.error = { code, message, retryable: true };
      goal.execution.state = "idle";
      commitGoal(s, goal, now(), "watchdog");
    });
    if (s.goal?.execution.runId)
      (sessions().cancelGoal ?? sessions().interrupt)(id);
  }
  async function prepare(session, activity, entry) {
    await goals.get({ threadId: session.id });
    let s = await flush(session.id);
    if (s.nativeGoalCleanupRequired)
      throw new Error("此会话的原生目标仍生效，请先在原生 CLI 中结束目标。");
    const requested = activity.input.goalRunId;
    if (
      requested &&
      (s.goal?.status !== "active" || s.goal.execution.runId !== requested)
    )
      throw new Error("目标续跑意图已撤销");
    if (s.goal?.status !== "active") return;
    const baseline = accounting.read(entry.nativeId);
    if (baseline.status === "partial") {
      await block(s.id, "accountingUnavailable", baseline.error);
      throw new Error(baseline.error);
    }
    const prior = await accounting.collect(session.id);
    s = await change(s.id, (_data, current) => {
      const g = current.goal;
      if (
        g?.status !== "active" ||
        (requested && g.execution.runId !== requested)
      )
        return;
      const goal = structuredClone(g);
      const nativeBinding = {
        nativeId: entry.nativeId,
        generation:
          g.nativeBinding.generation +
          (g.nativeBinding.nativeId !== entry.nativeId ? 1 : 0),
      };
      const runId = requested ?? activity.turn.id;
      for (const observation of prior) {
        const old = current.goalRuns?.[observation.id];
        if (old?.settledAt && observation.id !== runId)
          for (const result of observation.evidence)
            if (old.bindings[result.nativeId])
              old.bindings[result.nativeId].end ??= result.cursor;
      }
      goal.nativeBinding = nativeBinding;
      current.nativeId = entry.nativeId;
      goal.execution = {
        state: "running",
        runId,
        trigger: requested ? "goal" : "user",
      };
      (current.goalRuns ??= {})[runId] = {
        ...current.goalRuns?.[runId],
        goalId: g.id,
        goalRevision: g.revision,
        nativeBinding,
        bindings: {
          [entry.nativeId]: {
            start: baseline.cursor,
            ...(baseline.status !== "ready" && {
              awaitingFirstInvocation: true,
              boundAt: now(),
            }),
          },
        },
        excludedNativeIds: baseline.children ?? [],
        submittedAt: now(),
        execution: goal.execution,
      };
      commitGoal(current, goal, now(), "submitted");
      activity.goalRunId = runId;
    });
    if (!activity.goalRunId) throw new Error("目标执行已撤销");
    receipts.set(activity.goalRunId, {
      firstDue: Date.now() + hookDeadlineMs,
      seen: false,
    });
    return {
      type: "text",
      text: renderPrompt(prompts("audit"), { objective: s.goal.objective }),
    };
  }
  async function hook(p) {
    if (p.token !== token) throw new Error("目标 hook 令牌无效");
    if (!goalHookEvents.includes(p.event)) {
      await fault({ ...p, reason: "无效的 hook 事件" });
      throw new Error("无效的 hook 事件");
    }
    const data = await store.read();
    const owner = Object.values(data.sessions).find(
      (s) =>
        s.nativeId === (p.rootNativeId ?? p.nativeId) ||
        s.goalRuns?.[sessions().active.get(s.id)?.goalRunId]?.bindings?.[
          p.rootNativeId ?? p.nativeId
        ] ||
        Object.values(s.goalRuns ?? {}).some(
          (r) => r.bindings?.[p.nativeId]?.parent,
        ),
    );
    if (!owner) return p.event === "PreToolUse" ? { decision: "allow" } : {};
    // Paused/cleared goals leave normal conversation hooks inert. A revoked
    // native invocation remains terminal until its submitted ACP request settles.
    const live = sessions().active.get(owner.id);
    const { runId, run } = goalHookBinding(
      owner,
      live,
      p.nativeId,
      accounting.read,
    );
    if (!run)
      return owner.nativeGoalCleanupRequired
        ? goalHookDecision({ event: p.event, active: false })
        : p.event === "PreToolUse"
          ? { decision: "allow" }
          : {};
    const receipt =
      receipts.get(runId) ??
      structuredClone(run.hookReceipt ?? { seen: false });
    receipt.seen = true;
    receipt.lastEvent = p.event;
    receipt.lastAt = Date.now();
    const counts = (receipt.events ??= {});
    const nativeEvents = (counts[p.nativeId] ??= {});
    nativeEvents[p.event] = (nativeEvents[p.event] ?? 0) + 1;
    receipts.set(runId, receipt);
    if (p.nativeId !== run.nativeBinding.nativeId) {
      const discovered = collectGoalEvidence(run, accounting.read);
      if (!discovered.bindings[p.nativeId]) {
        const binding =
          p.event === "PreInvocation" &&
          discoverGoalChild(run, p.nativeId, accounting.read);
        if (!binding) {
          await block(
            owner.id,
            "accountingUnavailable",
            "无法核对目标子代理归属，已停止执行。",
          );
          return goalHookDecision({ event: p.event, active: false });
        }
        // Child hooks precede the persisted spawn result. The token-authenticated
        // native root event and observed parent call establish this binding.
        await change(owner.id, (_data, s) => {
          s.goalRuns[runId].bindings[p.nativeId] = {
            ...binding,
            boundAt: now(),
          };
        });
      }
    }
    await change(owner.id, (_data, s) => {
      s.goalRuns[runId].hookReceipt = structuredClone(receipt);
      if (
        p.event === "PostInvocation" ||
        (p.event === "Stop" && p.terminationReason !== "TERMINAL_CUSTOM_HOOK")
      ) {
        s.goalRuns[runId].requireUsage = true;
        const binding = s.goalRuns[runId].bindings[p.nativeId];
        if (binding) {
          binding.awaitingFirstInvocation = false;
          binding.requireUsage = true;
        }
      }
    });
    if (p.event === "Stop") await sessions().native.refresh(owner.id);
    let s = await flush(owner.id);
    const evidence = collectGoalEvidence(s.goalRuns[runId], accounting.read);
    if (
      p.event === "Stop" &&
      s.goal?.status === "active" &&
      goalReceiptGap(
        { ...s.goalRuns[runId], bindings: evidence.bindings },
        evidence,
        receipt,
      )
    ) {
      await block(
        owner.id,
        "hookUnavailable",
        "原生执行结束时缺少模型或工具 hook 回执，已停止自动执行。",
      );
      s = store.session(await store.read(), owner.id);
    }
    if (
      p.event === "Stop" &&
      s.goal?.status === "active" &&
      !goalBackground(await store.read(), s).pending.length &&
      p.nativeId === run.nativeBinding.nativeId
    ) {
      const root = evidence.evidence.find((e) => e.nativeId === p.nativeId);
      const last = root?.calls
        .filter((c) => c.step > run.bindings[p.nativeId].start)
        .at(-1);
      // Only a standalone marker in the latest native assistant body qualifies.
      // Quoted/tool/user/history strings never supply completion evidence.
      if (
        last?.content &&
        !last.hasCalls &&
        /^<!-- GOAL_COMPLETE -->\s*$/m.test(last.content) &&
        !/^\s*(?:>|```)/m.test(last.content)
      ) {
        await report(
          owner.id,
          {
            goalId: s.goal.id,
            revision: s.goal.revision,
            status: "complete",
            evidence: last.content.slice(0, 4000),
          },
          runId,
        );
        s = store.session(await store.read(), owner.id);
      }
    }
    const dependencies = goalBackground(await store.read(), s).pending;
    const waiting = dependencies.length > 0;
    if (waiting && s.goal?.status === "active")
      s = await change(s.id, (_data, current) => {
        const g = structuredClone(current.goal);
        g.execution.state = "waitingBackground";
        commitGoal(current, g, now(), "waitingBackground");
      });
    if (s.goal?.status !== "active")
      await sessions().native.recordGoalGate?.(owner.id, p.nativeId, runId);
    return goalHookDecision({
      event: p.event,
      active:
        s.goal?.status === "active" &&
        s.goal.id === run.goalId &&
        s.goal.nativeBinding.generation === run.nativeBinding.generation &&
        !s.goalRuns[runId].revokedAt,
      waiting:
        (p.event === "Stop" &&
          (waiting || p.nativeId !== run.nativeBinding.nativeId)) ||
        (p.event === "PostInvocation" &&
          dependencies.some((t) => t.source === "managed")),
      terminationReason: p.terminationReason,
      audit: renderPrompt(prompts("audit"), {
        objective: s.goal?.objective ?? "",
      }),
    });
  }
  async function fault(p) {
    if (p.token !== token) throw new Error("目标 hook 令牌无效");
    for (const s of Object.values((await store.read()).sessions)) {
      if (p.nativeId && s.nativeId !== p.nativeId) continue;
      if (
        sessions().active.get(s.id)?.goalRunId ||
        (s.goal?.execution.runId && sessions().native.busy?.(s.id))
      )
        await block(
          s.id,
          "hookUnavailable",
          "目标 hook 通信失败：" + String(p.reason).slice(0, 300),
        );
    }
    return {};
  }
  const report = createGoalReporter({ store, goals, goalBackground });
  async function settled(session, activity) {
    if (!activity.goalRunId) return;
    const id = session.id,
      runId = activity.goalRunId;
    let s = await flush(id);
    const receipt = receipts.get(runId);
    receipts.delete(runId);
    const run = s.goalRuns?.[runId];
    const evidence = run && collectGoalEvidence(run, accounting.read);
    if (
      (!receipt?.events?.[
        run?.invocationNativeId ?? run?.nativeBinding.nativeId
      ]?.Stop ||
        (run &&
          goalReceiptGap(
            { ...run, bindings: evidence.bindings },
            evidence,
            receipt,
          ))) &&
      s.goal?.status === "active" &&
      !activity.cancelled &&
      activity.turn.status !== "failed"
    )
      await block(
        id,
        "hookUnavailable",
        "目标 hook 未返回执行回执，已停止自动执行。",
      );
    s = await change(id, (_data, current) => {
      const run = current.goalRuns?.[runId];
      if (!run) return;
      run.acpUsage = activity.promptUsage ?? null;
      reconcileGoalUsage(_data, runId, run, activity.promptUsage);
      run.settledAt = now();
      if (
        !Object.values(_data.goalUsageEntries ?? {}).some(
          (e) => e.runId === runId && e.tokens > 0,
        )
      )
        for (const key of run.results ?? [])
          if (current.goalBackgroundResults?.[key])
            delete current.goalBackgroundResults[key].consumedAt;
      const pending = goalBackground(_data, current).pending.length;
      if (!pending || current.goal?.status !== "active")
        for (const [nativeId, binding] of Object.entries(run.bindings ?? {}))
          binding.end ??= run.cursors?.[nativeId] ?? binding.start;
      run.execution = { ...run.execution, state: "idle" };
      if (current.goal?.execution.runId !== runId) return;
      const g = structuredClone(current.goal);
      if (g.status === "active" && !run.revokedAt) {
        if (activity.turn.status === "failed") {
          g.status =
            /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXCEEDED|quota exceeded|rate limit exceeded|HTTP 429)\b/i.test(
              activity.turn.error?.message ?? "",
            )
              ? "usageLimited"
              : "blocked";
          g.error = {
            code: "executionFailed",
            message: activity.turn.error?.message,
            retryable: true,
          };
        } else if (activity.cancelled) g.status = "paused";
        g.execution.state = goalBackground(_data, current).pending.length
          ? "waitingBackground"
          : "queued";
      }
      if (g.status !== "active") g.execution.state = "idle";
      commitGoal(current, g, now(), "settled");
    });
    admission.wake();
  }
  const watchdog = createGoalWatchdog({
    store,
    sessions,
    receipts,
    accounting,
    flush,
    block,
    now,
    hookDeadlineMs,
  });
  const admission = createGoalAdmission({
    store,
    sessions,
    goals,
    flush,
    block,
    change,
    now,

    prompts,
  });
  const bindAuxiliary = createGoalAuxiliary({
    store,
    flush,
    block,
    change,
    now,

    receipts,
    hookDeadlineMs,
  });
  let checking = false,
    checkingJob;
  const timer = setInterval(() => {
    if (checking || closed) return;
    checking = true;
    checkingJob = watchdog()
      .then(admission.tick)
      .catch(() => {})
      .finally(() => {
        checking = false;
      });
  }, 500);
  timer.unref();
  return {
    async observeBackground(threadId, task) {
      await recordGoalBackground(change, threadId, task);
      admission.wake();
    },
    prepare,
    bindAuxiliary,
    settled,
    flush,
    async hook(p) {
      try {
        return await hook(p);
      } catch (error) {
        if (p.token === token)
          await fault({
            ...p,
            nativeId: p.rootNativeId,
            reason: error.message,
          });
        throw error;
      }
    },
    fault,
    report,
    install: (directory, socket) => installGoalHooks(directory, socket, token),
    wake: admission.wake,
    recover: admission.recover,
    close() {
      closed = true;
      clearInterval(timer);
      return Promise.all([checkingJob, admission.close()]);
    },
  };
}
