import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { createAgyGoals } from "../src/backends/agy/goals.mjs";
import { createGoalAccounting } from "../src/backends/agy/goal-accounting.mjs";
import { reconcileGoalUsage } from "../src/backends/agy/goal-accounting.mjs";
import { readGoalEvidence } from "../src/backends/agy/goal-evidence.mjs";
import { goalHookDecision } from "../src/backends/agy/goal-hooks.mjs";
import { createGoalAdmission } from "../src/backends/agy/goal-admission.mjs";
import { readPromptSections } from "../src/prompts.mjs";
import { goalNativeIdle } from "../src/backends/agy/goal-native.mjs";

test("首建会话的 gate 未绑定或缺少 throughIndex 时保持普通执行", () => {
  const snapshot = {
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [],
  };
  for (const session of [
    {},
    { goalNativeGate: null },
    { goalNativeGate: {} },
    { goalNativeGate: { throughIndex: 0 } },
    { nativeId: "native" },
    { nativeId: "native", goalNativeGate: { nativeId: "native" } },
    {
      nativeId: "native",
      goalNativeGate: { nativeId: "native", throughIndex: null },
    },
  ])
    assert.equal(goalNativeIdle(snapshot, session), false);
});

test("已绑定 gate 保持 idle、身份、步骤及任务终态判定", () => {
  const snapshot = {
    status: "ready",
    idle: true,
    fullyIdle: false,
    steps: [{ index: 0, status: 3 }],
  };
  const session = {
    nativeId: "native",
    goalNativeGate: { nativeId: "native", throughIndex: 0 },
  };
  assert.equal(goalNativeIdle(snapshot, session), true);
  assert.equal(goalNativeIdle({ ...snapshot, idle: false }, session), false);
  assert.equal(goalNativeIdle({ ...snapshot, status: "busy" }, session), false);
  assert.equal(
    goalNativeIdle(snapshot, { ...session, nativeId: "other" }),
    false,
  );
  assert.equal(
    goalNativeIdle({ ...snapshot, steps: [{ index: 1, status: 3 }] }, session),
    false,
  );
  assert.equal(
    goalNativeIdle({ ...snapshot, steps: [{ index: 0, status: 1 }] }, session),
    false,
  );
  for (const status of ["starting", "running", "unknown"])
    assert.equal(
      goalNativeIdle(snapshot, session, { task: { status } }),
      false,
    );
  assert.equal(
    goalNativeIdle(snapshot, session, { task: { status: "completed" } }),
    true,
  );
  assert.equal(
    goalNativeIdle(
      { ...snapshot, steps: [] },
      { ...session, goalNativeGate: { nativeId: "native", throughIndex: -1 } },
    ),
    true,
  );
});

const call = (step, patch = {}) => ({
  nativeId: "root",
  step,
  identity: "fixture:" + step,
  raw: { input: 170, output: 15, cache: 30, thought: 5 },
  tokens: 185,
  completeness: "ready",
  source: "transcript",
  ...patch,
});

test("goal闸门收尾要求原生idle、步骤与任务终态；新步骤使旧收据失效", () => {
  const s = {
    nativeId: "native",
    goalNativeGate: { nativeId: "native", throughIndex: 3 },
    nativeTasks: { t: { status: "completed" } },
  };
  const native = {
    status: "ready",
    idle: true,
    fullyIdle: false,
    steps: [{ index: 3, status: 3 }],
  };
  assert.equal(goalNativeIdle(native, s), true);
  assert.equal(goalNativeIdle({ ...native, idle: false }, s), false);
  assert.equal(
    goalNativeIdle(native, { ...s, nativeTasks: { t: { status: "running" } } }),
    false,
  );
  assert.equal(
    goalNativeIdle({ ...native, steps: [{ index: 4, status: 3 }] }, s),
    false,
  );
  assert.equal(
    goalNativeIdle(native, { ...s, nativeId: "new-generation" }),
    false,
  );
});
async function fixture(t, budget = 1000) {
  const root = await mkdtemp(join(tmpdir(), "agy-accounting-"));
  const store = createAgyStore(root, {
    ledgerPath: join(root, "ledger.sqlite"),
    runtimeId: "agy:fixture",
    backend: { id: "agy", type: "agy" },
  });
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.change((data) => {
    data.sessions.web = { id: "web", turns: [], nativeId: "root" };
  });
  const evidence = new Map([
    ["root", { status: "ready", calls: [], children: [], cursor: 0 }],
  ]);
  const accounting = createGoalAccounting({
    store,
    runtimeId: "agy:fixture",
    now: () => 10,
    read: (id) =>
      evidence.get(id) ?? {
        status: "missing",
        calls: [],
        children: [],
        cursor: -1,
      },
  });
  const goals = createAgyGoals({
    store,
    emit() {},
    now: () => 10,
    readNative: async () => null,
    accounting,
  });
  let g = (
    await goals.set({
      threadId: "web",
      origin: "user",
      expectedRevision: 0,
      objective: "测试调用计量",
      tokenBudget: budget,
    })
  ).goal;
  await store.change((data) => {
    const s = data.sessions.web;
    s.goal.execution = { state: "running", runId: "run" };
    s.goalRuns = {
      run: {
        goalId: g.id,
        goalRevision: g.revision,
        nativeBinding: g.nativeBinding,
        submittedAt: 10,
        bindings: { root: { start: 0 } },
      },
    };
  });
  const flush = async () => {
    const observations = await accounting.collect("web");
    return store.change((data) => {
      accounting.apply(data, data.sessions.web, observations);
      return structuredClone(data.sessions.web);
    });
  };
  return {
    store,
    goals,
    accounting,
    evidence,
    flush,
    read: async () => structuredClone((await store.read()).sessions.web),
  };
}

test("每调用185；ACP汇总、context.used、缓存和思考不二次累加；并发后代与压缩重放幂等", async (t) => {
  const f = await fixture(t);
  f.evidence.set("root", {
    status: "ready",
    calls: [call(1), call(3, { source: "compaction" })],
    children: ["child"],
    cursor: 3,
  });
  f.evidence.set("child", {
    status: "ready",
    calls: [call(1, { nativeId: "child" })],
    children: [],
    cursor: 1,
  });
  await f.store.change((data) => {
    data.sessions.web.tokenUsage = {
      total: 99999,
      last: { inputTokens: 99999 },
    };
    data.sessions.web.goalRuns.run.acpUsage = { totalTokens: 645 };
  });
  await Promise.all([f.flush(), f.flush()]);
  const s = await f.read();
  assert.equal(s.goal.tokensUsed, 555);
  assert.equal(Object.keys((await f.store.read()).goalUsageEntries).length, 3);
  assert.equal(s.goalRuns.run.cursors.child, 1);
  assert.equal(s.goalRuns.run.bindings.child.parent, "root");
  const run = s.goalRuns.run;
  reconcileGoalUsage(await f.store.read(), "run", run, {
    inputTokens: 340,
    outputTokens: 30,
    cachedReadTokens: 60,
  });
  assert.equal(run.reconciliation.status, "matched");
});

test("重启先核对原生idle，再续跑一次；历史子代理与关闭区间之后的用量排除", async (t) => {
  const f = await fixture(t, null),
    submitted = [];
  await f.store.change((d) => {
    const run = d.sessions.web.goalRuns.run;
    run.excludedNativeIds = ["old-child"];
    d.sessions.web.turns.push({
      id: "run",
      status: "completed",
      items: [],
      nativeExecution: {
        nativeId: "root",
        runId: "native-run",
        trajectoryId: "trajectory",
        startIndex: 0,
        bindingEvidence: { turnId: "run", kind: "submitted_input" },
      },
    });
  });
  f.evidence.get("root").children = ["old-child"];
  f.evidence.set("old-child", {
    status: "ready",
    calls: [call(1)],
    children: [],
    cursor: 1,
  });
  await f.flush();
  assert.equal((await f.read()).goal.tokensUsed, 0);
  let idle = false,
    occupied = false;
  const sessions = {
    busy: () => occupied,
    native: { refresh: async () => {} },
    prompt: async (...p) => {
      occupied = true;
      submitted.push(p);
    },
  };
  const admission = createGoalAdmission({
    store: f.store,
    goals: f.goals,
    sessions: () => sessions,
    flush: f.flush,
    change: (id, fn) =>
      f.store.change((d) => {
        fn(d, d.sessions[id]);
        return structuredClone(d.sessions[id]);
      }),
    block() {},
    now: () => 20,

    prompts: readPromptSections("agy/goal.md"),
    readExecution: () => ({
      status: "ready",
      fullyIdle: idle,
      steps: [
        { type: 14, index: 0, runId: "native-run", trajectoryId: "trajectory" },
      ],
    }),
  });
  t.after(admission.close);
  await admission.recover();
  await admission.tick();
  assert.equal(submitted.length, 0);
  console.log("RECOVERY before: busy; startup recover=1; submitted=0");
  idle = true;
  await admission.tick();
  assert.equal(submitted.length, 1);
  assert.equal(
    (await f.read()).goalRuns.run.recoveryEvidence.runId,
    "native-run",
  );
  console.log(
    "RECOVERY after: idle; tick only; submitted=1; native-run/trajectory verified",
  );
});

test("有限预算原子停止，真实值超额；修改预算先冲刷旧修订，设不限恢复", async (t) => {
  const f = await fixture(t, 200);
  const before = (await f.read()).goal;
  f.evidence.get("root").calls = [call(1), call(2)];
  const edited = await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: before.revision,
    tokenBudget: 300,
  });
  assert.equal(edited.goal.tokensUsed, 370);
  assert.equal(edited.goal.status, "budgetLimited");
  const entries = Object.values((await f.store.read()).goalUsageEntries);
  assert.ok(entries.every((e) => e.goalRevision === before.revision));
  const resumed = await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: edited.revision,
    tokenBudget: null,
  });
  assert.equal(resumed.goal.status, "active");
  assert.equal(resumed.goal.tokensUsed, 370);
});

test("缺报保留已知用量，有限预算blocked，修复后重放补账且须显式恢复", async (t) => {
  const f = await fixture(t, 1000);
  f.evidence.get("root").calls = [
    call(1),
    call(2, {
      tokens: 170,
      raw: { input: 170, output: null, cache: 30, thought: null },
      completeness: "missing",
    }),
  ];
  let s = await f.flush();
  assert.equal(s.goal.tokensUsed, 355);
  assert.equal(s.goal.usageStatus, "partial");
  assert.equal(s.goal.error.code, "accountingUnavailable");
  f.evidence.get("root").calls = [call(1), call(2)];
  s = await f.flush();
  assert.equal(s.goal.tokensUsed, 370);
  assert.equal(s.goal.usageStatus, "ready");
  assert.equal(s.goal.status, "blocked");
  assert.equal(
    Object.values((await f.store.read()).goalUsageEntries).find(
      (e) => e.step_index === 2,
    ).version,
    2,
  );
});

test("不限预算缺报保持active，旧generation完成信号无法改变新目标", async (t) => {
  const f = await fixture(t, null);
  f.evidence.get("root").calls = [
    call(1, { tokens: null, completeness: "missing" }),
  ];
  const s = await f.flush();
  assert.equal(s.goal.status, "active");
  assert.equal(s.goal.usageStatus, "missing");
  const result = await f.goals.project("web", {
    goalId: s.goal.id,
    expectedRevision: s.goal.revision,
    nativeBinding: { nativeId: "root", generation: 99 },
    status: "complete",
  });
  assert.equal(result.ignored, true);
});

test("PreInvocation终止后Stop放行；强制continue冲突负例有guard，工具被deny", () => {
  for (const active of [false, true]) {
    assert.deepEqual(
      goalHookDecision({
        event: "Stop",
        active,
        terminationReason: "TERMINAL_CUSTOM_HOOK",
        audit: "audit",
      }),
      {},
    );
  }
  assert.deepEqual(
    goalHookDecision({ event: "PreInvocation", active: false }),
    { terminationBehavior: "terminate" },
  );
  assert.equal(
    goalHookDecision({ event: "PreToolUse", active: false }).decision,
    "deny",
  );
  assert.equal(
    goalHookDecision({ event: "Stop", active: true, waiting: true }).decision,
    undefined,
  );
  assert.equal(
    goalHookDecision({ event: "Stop", active: true, audit: "audit" }).decision,
    "continue",
  );
});

test("真实transcript格式读取保留缺报原始值，子代理绑定和路径校验", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-transcript-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "00000000-0000-0000-0000-000000000001";
  const dir = join(
    root,
    ".gemini/antigravity-cli/brain",
    id,
    ".system_generated/logs",
  );
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      source: "MODEL",
      input_tokens: 170,
      output_tokens: 15,
      cache_read_tokens: 30,
      thought_tokens: 5,
    }) + "\n",
  );
  const result = readGoalEvidence(id, root);
  assert.equal(result.calls[0].tokens, 185);
  assert.deepEqual(result.calls[0].raw, {
    input: 170,
    output: 15,
    cache: 30,
    thought: 5,
  });
  assert.equal(readGoalEvidence("../../other", root).status, "missing");
});

test("ACP保持打开不额外prompt；budgetLimited完成仅存事实，恢复合并一次且旧结果在审计前", async (t) => {
  const f = await fixture(t, null),
    submitted = [];
  let busy = true;
  const sessions = {
    busy: () => busy,
    native: { refresh: async () => {} },
    prompt: async (...p) => {
      busy = true;
      submitted.push(p);
    },
  };
  const change = (id, fn) =>
    f.store.change((d) => {
      fn(d, d.sessions[id]);
      return structuredClone(d.sessions[id]);
    });
  const admission = createGoalAdmission({
    store: f.store,
    goals: f.goals,
    sessions: () => sessions,
    flush: f.flush,
    change,
    block() {},
    now: () => 20,

    readExecution: () => ({ status: "ready", fullyIdle: true, steps: [] }),
    prompts: readPromptSections("agy/goal.md"),
  });
  t.after(admission.close);
  await admission.tick();
  assert.equal(submitted.length, 0);
  await f.store.change((d) => {
    const s = d.sessions.web;
    s.goal.status = "budgetLimited";
    s.goal.tokenBudget = 100;
    s.goal.tokensUsed = 185;
    s.goalRuns.run.settledAt = 15;
    s.goalBackgroundTasks = {
      done: {
        id: "done",
        threadId: "web",
        goalId: s.goal.id,
        nativeBinding: s.goal.nativeBinding,
        status: "completed",
        title: "旧结果",
        result: "先消费",
      },
    };
  });
  busy = false;
  await admission.tick();
  assert.equal(submitted.length, 0);
  let g = (await f.read()).goal;
  await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: g.revision,
    tokenBudget: null,
  });
  await Promise.all([admission.tick(), admission.tick(), admission.tick()]);
  assert.equal(submitted.length, 1);
  assert.match(submitted[0][3][0].text, /先消费/);
  g = (await f.read()).goal;
  await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: g.revision,
    status: "paused",
  });
  busy = false;
  await admission.recover();
  assert.equal(submitted.length, 1);
});

for (const status of ["paused", "budgetLimited"])
  test(`${status} 后结果留存，替换目标归档且新审计无旧结果`, async (t) => {
    const f = await fixture(t, null),
      submitted = [];
    let busy = false;
    await f.store.change((d) => {
      const s = d.sessions.web;
      s.goal.status = status;
      s.goalRuns.run.settledAt = 15;
      s.goalBackgroundResults = {
        old: { goalId: s.goal.id, result: "OLD_SECRET_RESULT" },
      };
    });
    const g = (await f.read()).goal;
    await f.goals.set({
      threadId: "web",
      origin: "user",
      expectedRevision: g.revision,
      replace: true,
      objective: "NEW_OBJECTIVE",
    });
    assert.equal((await f.read()).goalBackgroundResults.old.archivedAt, 10);
    const admission = createGoalAdmission({
      store: f.store,
      goals: f.goals,
      sessions: () => ({
        busy: () => busy,
        native: { refresh: async () => {} },
        prompt: async (...args) => {
          busy = true;
          submitted.push(args);
        },
      }),
      flush: f.flush,
      change: (id, fn) =>
        f.store.change((d) => {
          fn(d, d.sessions[id]);
          return structuredClone(d.sessions[id]);
        }),
      block() {},
      now: () => 20,

      readExecution: () => ({ status: "ready", fullyIdle: true, steps: [] }),
      prompts: readPromptSections("agy/goal.md"),
    });
    t.after(admission.close);
    await admission.tick();
    assert.equal(submitted.length, 1);
    assert.doesNotMatch(JSON.stringify(submitted[0][3]), /OLD_SECRET_RESULT/);
    assert.match(JSON.stringify(submitted[0][3]), /NEW_OBJECTIVE/);
  });

test("已结算空日志仍保留缺报并允许晚到用量补账", async (t) => {
  const f = await fixture(t, null);
  await f.store.change((d) => {
    const run = d.sessions.web.goalRuns.run;
    run.requireUsage = true;
    run.settledAt = 20;
    run.bindings.root.end = 2;
  });
  await f.flush();
  assert.equal((await f.read()).goal.usageStatus, "missing");
  await f.flush();
  assert.equal((await f.read()).goal.usageStatus, "missing");
  assert.equal((await f.read()).goalRuns.run.accountingFinal, false);
  f.evidence.get("root").calls = [call(1)];
  await f.flush();
  assert.equal((await f.read()).goal.tokensUsed, 185);
  assert.equal((await f.read()).goal.usageStatus, "ready");
  assert.equal((await f.read()).goalRuns.run.accountingFinal, true);
});
