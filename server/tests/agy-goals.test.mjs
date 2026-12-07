import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { createAgyGoals } from "../src/backends/agy/goals.mjs";
import { readNativeGoal } from "../src/backends/agy/goal-native.mjs";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "agy-goals-"));
  const exchange = {
    ledgerPath: join(root, "exchange.sqlite"),
    runtimeId: "agy:test",
    backend: { id: "agy", type: "agy" },
  };
  let store = createAgyStore(root, exchange),
    time = 10;
  const events = [],
    cancelled = [];
  const make = () =>
    createAgyGoals({
      store,
      emit: (e) => events.push(e),
      interrupt: (...p) => cancelled.push(p),
      now: () => time,
      readNative: async () => null,
      ...options,
    });
  await store.change((data) => {
    data.sessions.web = { id: "web", turns: [], nativeId: "native" };
  });
  let goals = make();
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    events,
    cancelled,
    get store() {
      return store;
    },
    get goals() {
      return goals;
    },
    time: (value) => {
      time = value;
    },
    read: async () => (await store.read()).sessions.web,
    async set(params = {}) {
      const { goal, revision } = await goals.get({ threadId: "web" });
      return goals.set({
        threadId: "web",
        origin: "user",
        expectedRevision: revision,
        ...params,
      });
    },
    async restart() {
      await store.close();
      store = createAgyStore(root, exchange);
      goals = make();
      await goals.recover();
    },
  };
}
const binding = (goal, patch = {}) => ({
  goalId: goal.id,
  expectedRevision: goal.revision,
  nativeBinding: goal.nativeBinding,
  ...patch,
});

test("目标模型写入 Exchange，修改保留身份和累计用量，替换归档并从零开始", async (t) => {
  const f = await fixture(t);
  const first = (await f.set({ objective: "完成验收", tokenBudget: 1000 }))
    .goal;
  assert.equal(first.execution.state, "queued");
  assert.equal(first.accountingModel, "uncached-input-plus-output-v1");
  await f.store.change((data) => {
    data.sessions.web.goal.tokensUsed = 200;
    data.goalUsageEntries.call = { goalId: first.id, tokens: 200 };
  });
  f.time(25);
  const edited = (
    await f.set({ objective: "完成验收与记录", tokenBudget: 1200 })
  ).goal;
  assert.equal(edited.id, first.id);
  assert.equal(edited.revision, first.revision + 1);
  assert.equal(edited.tokensUsed, 200);
  assert.equal(edited.timeUsedSeconds, 15);
  const replacement = (await f.set({ objective: "下一目标", replace: true }))
    .goal;
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.tokensUsed, 0);
  assert.ok(
    (await f.read()).goalHistory.some(
      (x) => x.goal?.id === first.id && x.goal.tokensUsed === 200,
    ),
  );
  assert.equal((await f.store.read()).goalUsageEntries.call.tokens, 200);
});

test("两个页面 CAS 只有一个写入，双击与断线重放幂等且防止 mutationId 复用", async (t) => {
  const f = await fixture(t);
  const g = (await f.set({ objective: "原目标" })).goal;
  const base = {
    threadId: "web",
    origin: "user",
    expectedRevision: g.revision,
  };
  const results = await Promise.all([
    f.goals.set({ ...base, objective: "页面一" }),
    f.goals.set({ ...base, objective: "页面二" }),
  ]);
  assert.equal(results.filter((x) => x.conflict).length, 1);
  const latest = (await f.read()).goal;
  const mutation = {
    ...base,
    expectedRevision: latest.revision,
    objective: "单次保存",
    mutationId: "double-click",
  };
  const [a, b] = await Promise.all([
    f.goals.set(mutation),
    f.goals.set(mutation),
  ]);
  assert.equal(a.goal.revision, b.goal.revision);
  assert.equal(b.replayed, true);
  await assert.rejects(
    f.goals.set({ ...mutation, objective: "复用" }),
    /mutationId/,
  );
  const before = f.events.length;
  const same = await f.set({ objective: "单次保存" });
  assert.equal(same.goal.revision, a.goal.revision);
  assert.equal(f.events.length, before);
});

test("清除保留计量与 tombstone，迟到 complete 和旧修订执行均被隔离", async (t) => {
  const f = await fixture(t);
  const g = (await f.set({ objective: "待清除" })).goal;
  await f.store.change((data) => {
    data.goalUsageEntries.entry = { goalId: g.id, tokens: 42 };
  });
  const running = await f.goals.project(
    "web",
    binding(g, { execution: "running", runId: "run" }),
  );
  const old = await f.goals.project(
    "web",
    binding(g, { status: "complete", runId: "run" }),
  );
  assert.equal(old.ignored, true);
  const cleared = await f.goals.clear({
    threadId: "web",
    origin: "user",
    expectedRevision: running.goal.revision,
  });
  assert.equal(cleared.goal, null);
  assert.ok(cleared.revision > running.goal.revision);
  assert.equal(
    (
      await f.goals.project(
        "web",
        binding(running.goal, { status: "complete", runId: "run" }),
      )
    ).ignored,
    true,
  );
  assert.equal((await f.read()).goal, null);
  assert.equal((await f.store.read()).goalUsageEntries.entry.tokens, 42);
  assert.equal(f.cancelled.length, 1);
  assert.ok((await f.read()).goalRuns.run.revokedAt);
  assert.equal(f.events.at(-1).method, "thread/goal/cleared");
});

test("预算耗尽时恢复保持 budgetLimited，提高总预算恢复且保留已用量", async (t) => {
  const f = await fixture(t);
  await f.set({ objective: "有限目标", tokenBudget: 100 });
  await f.store.change((data) => {
    data.sessions.web.goal.tokensUsed = 110;
    data.sessions.web.goal.status = "budgetLimited";
  });
  const limited = (await f.set({ status: "active" })).goal;
  assert.equal(limited.status, "budgetLimited");
  assert.equal(limited.execution.state, "idle");
  const active = (await f.set({ status: "active", tokenBudget: 200 })).goal;
  assert.equal(active.status, "active");
  assert.equal(active.tokensUsed, 110);
  assert.equal(active.execution.state, "queued");
});

test("执行失败可重试，已完成证据和最后执行错误独立保留", async (t) => {
  const f = await fixture(t);
  let g = (await f.set({ objective: "可重试" })).goal;
  g = (
    await f.goals.project(
      "web",
      binding(g, {
        error: {
          code: "executionFailed",
          message: "网络断开",
          evidence: "receipt",
        },
        runId: "run",
      }),
    )
  ).goal;
  assert.equal(g.status, "blocked");
  assert.equal(g.error.retryable, true);
  g = (await f.set({ status: "active" })).goal;
  assert.equal(g.error, null);
  assert.equal(g.status, "active");
  g = (
    await f.goals.project(
      "web",
      binding(g, { status: "complete", runId: "run2", evidence: "产物已核对" }),
    )
  ).goal;
  g = (
    await f.goals.project(
      "web",
      binding(g, {
        error: { code: "executionFailed", message: "末次执行失败" },
        runId: "run2",
      }),
    )
  ).goal;
  assert.equal(g.status, "complete");
  assert.equal(g.error, null);
  assert.equal(g.completion.evidence, "产物已核对");
  assert.equal(g.execution.lastError.message, "末次执行失败");
});

test("状态机覆盖 usageLimited 和执行五态，缺用量的有限目标要求恢复计量", async (t) => {
  const f = await fixture(t);
  let g = (await f.set({ objective: "状态验证" })).goal;
  for (const execution of [
    "running",
    "waitingBackground",
    "recovering",
    "queued",
    "idle",
  ]) {
    g = (await f.goals.project("web", binding(g, { execution }))).goal;
    assert.equal(g.execution.state, execution);
  }
  g = (await f.goals.project("web", binding(g, { status: "usageLimited" })))
    .goal;
  assert.equal(g.status, "usageLimited");
  g = (await f.set({ status: "active" })).goal;
  assert.equal(g.status, "active");
  await f.store.change((data) => {
    data.sessions.web.goal.usageStatus = "missing";
  });
  g = (await f.set({ status: "active", tokenBudget: 100 })).goal;
  assert.equal(g.status, "blocked");
  assert.equal(g.error.code, "accountingUnavailable");
  await assert.rejects(
    f.goals.set({
      threadId: "web",
      origin: "model",
      expectedRevision: g.revision,
    }),
    /用户操作/,
  );
  await assert.rejects(f.set({ status: "complete" }), /状态/);
});

test("active 与 paused 重启保存：active 进入 recovering，paused 保持静止，回滚像独立", async (t) => {
  const f = await fixture(t);
  const legacy = join(f.root, "state.json");
  await writeFile(
    legacy,
    JSON.stringify({ sessions: { poison: { goal: { objective: "旧像" } } } }),
  );
  await f.set({ objective: "持续目标" });
  f.time(30);
  await f.restart();
  let s = await f.read();
  assert.equal(s.goal.status, "active");
  assert.equal(s.goal.execution.state, "recovering");
  assert.equal(s.goal.timeUsedSeconds, 20);
  assert.equal((await f.store.read()).sessions.poison, undefined);
  await f.set({ status: "paused" });
  const paused = (await f.read()).goal;
  f.time(100);
  await f.restart();
  assert.deepEqual((await f.read()).goal, paused);
  assert.match(await readFile(legacy, "utf8"), /旧像/);
});

test("旧原生目标显式 blocked，清除只移除当前投影，重新创建仍要求原生清理", async (t) => {
  const f = await fixture(t, {
    readNative: async () => ({ objective: "原生待取消目标" }),
  });
  let result = await f.goals.get({ threadId: "web" });
  assert.equal(result.goal.error.code, "nativeGoalCleanupRequired");
  const revision = result.goal.revision;
  await f.goals.get({ threadId: "web" });
  assert.equal((await f.read()).goal.revision, revision);
  result = await f.goals.clear({
    threadId: "web",
    origin: "user",
    expectedRevision: revision,
  });
  assert.equal(result.goal, null);
  assert.equal((await f.goals.get({ threadId: "web" })).goal, null);
  result = await f.set({ objective: "网页新目标" });
  assert.equal(result.goal.status, "blocked");
  assert.equal(result.nativeGoalCleanupRequired, true);
});

test("原生 transcript 识别用户 slash 扩展，工具与引用标记保留目标，MODEL 取消结束", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-goal-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "00000000-0000-0000-0000-000000000001",
    dir = join(
      root,
      ".gemini/antigravity-cli/brain",
      id,
      ".system_generated/logs",
    );
  await mkdir(dir, { recursive: true });
  const rows = [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      content:
        "<USER_REQUEST>\n/goal 完成核对\n</USER_REQUEST>\n/goal is a [Slash Command]:",
    },
    {
      type: "TOOL_RESULT",
      source: "TOOL",
      status: "DONE",
      content: "<!-- GOAL_COMPLETE -->",
    },
  ];
  const save = () =>
    writeFile(
      join(dir, "transcript.jsonl"),
      rows.map(JSON.stringify).join("\n"),
    );
  await save();
  assert.equal((await readNativeGoal(id, root)).objective, "完成核对");
  rows.push({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    content: "已结束 <!-- GOAL_CANCELLED -->",
  });
  await save();
  assert.equal(await readNativeGoal(id, root), null);
});

test("空投影使用清除修订执行 CAS，阻止目标创建与清除后的 ABA 覆盖", async (t) => {
  const f = await fixture(t);
  const g = (await f.set({ objective: "曾存在" })).goal;
  const cleared = await f.goals.clear({
    threadId: "web",
    origin: "user",
    expectedRevision: g.revision,
  });
  const late = await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: 0,
    objective: "迟到旧页面",
  });
  assert.equal(late.conflict, true);
  assert.equal(late.goal, null);
  const fresh = await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: cleared.revision,
    objective: "新目标",
  });
  assert.equal(fresh.goal.objective, "新目标");
  assert.ok(fresh.goal.revision > cleared.revision);
});

test("原生会话切换隔离旧完成信号并递增绑定 generation", async (t) => {
  const f = await fixture(t);
  const g = (await f.set({ objective: "跨原生恢复" })).goal;
  await f.store.change((data) => {
    data.sessions.web.nativeId = "new-native";
  });
  assert.equal(
    (await f.goals.project("web", binding(g, { status: "complete" }))).ignored,
    true,
  );
  const next = (await f.goals.get({ threadId: "web" })).goal;
  assert.equal(next.nativeBinding.nativeId, "new-native");
  assert.equal(next.nativeBinding.generation, g.nativeBinding.generation + 1);
  assert.equal(next.execution.state, "recovering");
  assert.equal(next.status, "active");
});

test("原生清理收据绑定输入步骤与generation，明确取消才解除并保持暂停", async (t) => {
  let native = { objective: "old", inputStep: 4 };
  const f = await fixture(t, { readNative: async () => native });
  await f.goals.get({ threadId: "web" });
  let s = await f.read();
  assert.equal(s.nativeGoalCleanup.nativeId, s.nativeId);
  native = null;
  await f.goals.get({ threadId: "web" });
  assert.equal((await f.read()).nativeGoalCleanupRequired, true);
  native = { retired: true, inputStep: 2, terminalStep: 6 };
  await f.goals.get({ threadId: "web" });
  assert.equal((await f.read()).nativeGoalCleanupRequired, true);
  native = { retired: true, inputStep: 4, terminalStep: 6 };
  const result = await f.goals.get({ threadId: "web" });
  assert.equal(result.nativeGoalCleanupRequired, false);
  assert.equal(result.goal.status, "paused");
  assert.equal(result.goal.error, null);
});

test("升级清除历史预算发布门槛并保留目标、预算与累计用量", async (t) => {
  const f = await fixture(t);
  const before = (await f.set({ objective: "保留旧目标", tokenBudget: 2000 }))
    .goal;
  await f.store.change((d) => {
    const g = d.sessions.web.goal;
    g.status = "blocked";
    g.tokensUsed = 355;
    g.error = { code: "budgetUnverified", message: "legacy release gate" };
  });
  await f.restart();
  const g = (await f.read()).goal;
  assert.equal(g.id, before.id);
  assert.equal(g.tokenBudget, 2000);
  assert.equal(g.tokensUsed, 355);
  assert.equal(g.status, "paused");
  assert.equal(g.error, null);
  const result = await f.set({ status: "active" });
  assert.equal(result.goal.status, "active");
});
