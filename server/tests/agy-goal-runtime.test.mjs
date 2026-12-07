import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, chmod } from "node:fs/promises";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { createAgyGoals } from "../src/backends/agy/goals.mjs";
import { createGoalAccounting } from "../src/backends/agy/goal-accounting.mjs";
import { createAgyGoalRuntime } from "../src/backends/agy/goal-runtime.mjs";
import { receiveIpc, sendIpc } from "../src/backends/agy/worker-ipc.mjs";

async function fixture(t, budget = null) {
  const root = await mkdtemp(join(tmpdir(), "agy-goal-runtime-"));
  const store = createAgyStore(root);
  await store.change((data) => {
    data.sessions.web = { id: "web", nativeId: "native", turns: [] };
  });
  const evidence = { status: "ready", calls: [], cursor: 0, children: [] };
  const evidenceById = new Map([["native", evidence]]);
  const active = new Map(),
    cancelled = [],
    events = [];
  const sessions = {
    active,
    busy: () => true,
    interrupt: (id) => cancelled.push(id),
    native: { refresh: async () => {} },
  };
  const accounting = createGoalAccounting({
    store,
    runtimeId: "agy:test",
    now: () => 10,
    read: (id) =>
      evidenceById.get(id) ?? {
        status: "missing",
        calls: [],
        cursor: -1,
        children: [],
      },
  });
  const goals = createAgyGoals({
    store,
    emit: (e) => events.push(e),
    readNative: async () => null,
    now: () => 10,
    accounting,
    interrupt: (id) => sessions.interrupt(id),
  });
  const runtime = createAgyGoalRuntime({
    store,
    goals,
    accounting,
    sessions: () => sessions,
    emit: (e) => events.push(e),
    now: () => 10,
  });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.install(root, join(root, "fake.sock"));
  const hookConfig = JSON.parse(
    await readFile(join(root, ".agents/hooks.json"), "utf8"),
  );
  const token = /'([^']+)'$/.exec(
    hookConfig["claudex-goal"].Stop[0].command,
  )[1];
  await goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: 0,
    objective: "核对产物",
    tokenBudget: budget,
  });
  const activity = { turn: { id: "run", status: "completed" }, input: {} };
  active.set("web", activity);
  await runtime.prepare((await store.read()).sessions.web, activity, {
    nativeId: "native",
  });
  const hook = (event, patch = {}) =>
    runtime.hook({
      token,
      nativeId: "native",
      rootNativeId: "native",
      event,
      ...patch,
    });
  return {
    root,
    store,
    goals,
    runtime,
    activity,
    active,
    cancelled,
    events,
    evidence,
    evidenceById,
    token,
    hook,
    read: async () => (await store.read()).sessions.web.goal,
    response(content = "产物已核对\n<!-- GOAL_COMPLETE -->", patch = {}) {
      evidence.cursor = 1;
      evidence.calls = [
        {
          nativeId: "native",
          step: 1,
          identity: "fixture-call",
          raw: { input: 170, output: 15, cache: 30, thought: 5 },
          tokens: 185,
          completeness: "ready",
          source: "transcript",
          content,
          ...patch,
        },
      ];
    },
  };
}

test("目标期间的独立整理transcript归根目标，压缩与标题调用隔离", async (t) => {
  const f = await fixture(t, 1000);
  const activity = {
    input: { compaction: true },
    turn: { id: "compact-run", status: "completed" },
  };
  f.active.set("web", activity);
  const compact = { status: "ready", cursor: 0, calls: [], children: [] };
  f.evidenceById.set("compactor", compact);
  await f.runtime.bindAuxiliary({ id: "web" }, activity, "compactor");
  const hook = (event) =>
    f.runtime.hook({
      token: f.token,
      event,
      nativeId: "compactor",
      rootNativeId: "compactor",
    });
  await hook("PreInvocation");
  compact.cursor = 1;
  compact.calls = [
    {
      nativeId: "compactor",
      step: 1,
      identity: "compression-call",
      raw: { input: 170, output: 15, cache: 30, thought: 5 },
      tokens: 185,
      completeness: "ready",
      source: "transcript",
      content: "summary",
    },
  ];
  f.evidenceById.set("title", { ...compact });
  await hook("PostInvocation");
  assert.deepEqual(await hook("Stop"), {});
  activity.promptUsage = {
    inputTokens: 170,
    outputTokens: 15,
    cachedReadTokens: 30,
  };
  await f.runtime.settled({ id: "web" }, activity);
  assert.equal((await f.read()).tokensUsed, 185);
  const data = await f.store.read();
  assert.equal(
    data.sessions.web.goalRuns[activity.goalRunId].reconciliation.status,
    "matched",
  );
  assert.equal(Object.values(data.goalUsageEntries)[0].source, "compaction");
});

test("真实hook决策读取共享账本：达到预算阻止下一调用，Stop不强制继续", async (t) => {
  const f = await fixture(t, 185);
  assert.deepEqual(await f.hook("PreInvocation"), {});
  f.response("尚待完成");
  assert.deepEqual(await f.hook("PreInvocation"), {
    terminationBehavior: "terminate",
  });
  assert.deepEqual(
    await f.hook("Stop", { terminationReason: "TERMINAL_CUSTOM_HOOK" }),
    {},
  );
  const g = await f.read();
  assert.equal(g.status, "budgetLimited");
  assert.equal(g.tokensUsed, 185);
});

test("managed依赖经同一goal admission持久保存，等待时Post终止并拒绝提前完成", async (t) => {
  const f = await fixture(t, 1000);
  const g = await f.read();
  await f.runtime.observeBackground("web", {
    id: "managed-task",
    goalId: g.id,
    status: "running",
    title: "验证依赖",
  });
  f.response("等待后台验证");
  assert.deepEqual(await f.hook("PostInvocation"), {
    terminationBehavior: "terminate",
  });
  assert.equal((await f.read()).execution.state, "waitingBackground");
  const current = await f.read();
  await assert.rejects(
    f.runtime.report(
      "web",
      {
        goalId: current.id,
        revision: current.revision,
        status: "complete",
        evidence: "提前完成",
      },
      "run",
    ),
    /后台依赖/,
  );
  await f.runtime.observeBackground("web", {
    id: "managed-task",
    goalId: g.id,
    status: "completed",
    result: "验证通过",
  });
  const s = (await f.store.read()).sessions.web;
  assert.equal(s.goalBackgroundTasks["managed-task"].source, "managed");
  assert.equal(s.goalBackgroundTasks["managed-task"].result, "验证通过");
});

test("原生命令hook收到非法JSON时向Worker报告故障并终止", async (t) => {
  const f = await fixture(t);
  const socket = join(f.root, "hook.sock");
  const server = createServer((peer) => {
    peer.on("error", () => {});
    receiveIpc(peer, (r) =>
      f.runtime.fault(r.params).then(
        (result) => sendIpc(peer, { id: r.id, result }),
        (error) => sendIpc(peer, { id: r.id, error: error.message }),
      ),
    );
  });
  server.listen(socket);
  await once(server, "listening");
  await chmod(socket, 0o600);
  t.after(() => new Promise((r) => server.close(r)));
  const child = spawn(
    process.execPath,
    ["server/src/backends/agy/goal-hook-client.mjs", socket, f.token],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (b) => {
    output += b;
  });
  child.stdin.end("{invalid-json");
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(JSON.parse(output).terminationBehavior, "terminate");
  assert.equal((await f.read()).error.code, "hookUnavailable");
  assert.ok(f.cancelled.includes("web"));
});

test("非法hook事件和失联故障均Worker取消并blocked；过期令牌无更新权限", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.runtime.hook({ token: "expired", event: "Stop" }),
    /令牌/,
  );
  assert.equal((await f.read()).status, "active");
  await assert.rejects(f.hook("invalid-json-event"), /事件/);
  assert.equal((await f.read()).error.code, "hookUnavailable");
  assert.ok(f.cancelled.includes("web"));
});

test("日志缺失有限预算blocked保留已知用量；不限预算watchdog故障也停止执行", async (t) => {
  const f = await fixture(t, 1000);
  f.response("进行中");
  await f.hook("PostInvocation");
  f.evidence.status = "partial";
  f.evidence.calls = [];
  assert.deepEqual(await f.hook("PreInvocation"), {
    terminationBehavior: "terminate",
  });
  assert.equal((await f.read()).tokensUsed, 185);
  assert.equal((await f.read()).error.code, "accountingUnavailable");
});

test("完成证据仅接受当前assistant独立标记，引用和工具结果不完成", async (t) => {
  const f = await fixture(t);
  await f.hook("PreInvocation");
  f.response("> <!-- GOAL_COMPLETE -->");
  await f.hook("PostInvocation");
  assert.equal((await f.hook("Stop")).decision, "continue");
  f.response("<!-- GOAL_COMPLETE -->", { hasCalls: true });
  assert.equal((await f.hook("Stop")).decision, "continue");
  f.response();
  assert.deepEqual(await f.hook("Stop"), {});
  assert.equal((await f.read()).status, "complete");
  assert.match((await f.read()).completion.evidence, /产物已核对/);
});

test("模型报告权限隔离，旧修订拒绝；用户暂停后的普通对话hook为空", async (t) => {
  const f = await fixture(t);
  let g = await f.read();
  await assert.rejects(
    f.runtime.report(
      "web",
      {
        goalId: g.id,
        revision: g.revision,
        status: "active",
        evidence: "resume",
      },
      "run",
    ),
    /用户控制/,
  );
  await assert.rejects(
    f.runtime.report(
      "web",
      {
        goalId: g.id,
        revision: g.revision,
        status: "complete",
        evidence: "done",
        tokenBudget: 9999,
      },
      "run",
    ),
    /用户控制/,
  );
  await assert.rejects(
    f.runtime.report(
      "web",
      { goalId: g.id, revision: 0, status: "complete", evidence: "done" },
      "run",
    ),
    /修订/,
  );
  await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: g.revision,
    status: "paused",
  });
  assert.deepEqual(await f.hook("PreInvocation"), {
    terminationBehavior: "terminate",
  });
  await f.runtime.settled({ id: "web" }, f.activity);
  f.active.clear();
  assert.deepEqual(await f.hook("PreInvocation"), {
    terminationBehavior: "terminate",
  });
  f.evidence.latestInputStep = 2;
  assert.deepEqual(await f.hook("PreInvocation"), {});
  g = await f.read();
  assert.equal(g.status, "paused");
});

test("普通会话 PreToolUse 显式允许，其他 hook 事件保持空响应", async (t) => {
  const f = await fixture(t);
  await f.store.change((data) => {
    data.sessions.ordinary = {
      id: "ordinary",
      nativeId: "ordinary-native",
      turns: [],
    };
  });
  for (const nativeId of ["ordinary-native", "untracked-native"])
    for (const event of [
      "PreToolUse",
      "PreInvocation",
      "PostInvocation",
      "Stop",
    ])
      assert.deepEqual(
        await f.runtime.hook({
          token: f.token,
          nativeId,
          rootNativeId: nativeId,
          event,
        }),
        event === "PreToolUse" ? { decision: "allow" } : {},
      );
});

for (const mutation of ["pause", "clear"])
  test(`用户 ${mutation} 后已提交目标仍拒绝工具，新普通输入边界恢复允许`, async (t) => {
    const f = await fixture(t);
    const goal = await f.read();
    const params = {
      threadId: "web",
      origin: "user",
      expectedRevision: goal.revision,
    };
    if (mutation === "pause")
      await f.goals.set({ ...params, status: "paused" });
    else await f.goals.clear(params);
    const denied = { decision: "deny", reason: "Goal execution is suspended" };
    assert.deepEqual(await f.hook("PreToolUse"), denied);
    await f.runtime.settled({ id: "web" }, f.activity);
    f.active.clear();
    assert.deepEqual(await f.hook("PreToolUse"), denied);
    f.evidence.latestInputStep = 2;
    assert.deepEqual(await f.hook("PreToolUse"), { decision: "allow" });
    assert.deepEqual(await f.hook("PreInvocation"), {});
  });

for (const status of ["complete", "blocked"])
  test(`原生后台MCP update_goal ${status} 由真实runtime接受当前goalRunId`, async (t) => {
    const { createAgyExecutionBridge } =
      await import("../src/backends/agy/execution-bridge.mjs");
    const f = await fixture(t);
    const g = await f.read(),
      entry = { id: "web" };
    f.active.clear();
    await f.store.change((d) =>
      d.sessions.web.turns.push({
        automatic: true,
        status: "inProgress",
        goalRunId: "run",
        goalBindingEvidence: { originTurnId: "run", inputIndex: 0 },
      }),
    );
    const bridge = createAgyExecutionBridge({
      store: f.store,
      sessions: () => ({
        active: f.active,
        tokens: new Map([["token", entry]]),
        native: { busy: () => true, refresh: async () => {} },
      }),
      goals: () => f.goals,
      goalRuntime: () => f.runtime,
    });
    const result = await bridge.invoke({
      token: "token",
      tool: "update_goal",
      input: {
        goalId: g.id,
        revision: g.revision,
        status,
        evidence: "daemon callback verified",
      },
    });
    assert.equal(result.goal.status, status);
    assert.equal((await f.read()).execution.runId, "run");
  });

test("hook IPC超时返回结构化终止并向Worker报告故障", async (t) => {
  const f = await fixture(t),
    socket = join(f.root, "timeout.sock");
  const server = createServer((peer) => {
    peer.on("error", () => {});
    receiveIpc(peer, (r) => {
      if (r.method === "goal/hook") return;
      f.runtime
        .fault(r.params)
        .then((result) => sendIpc(peer, { id: r.id, result }));
    });
  });
  server.listen(socket);
  await once(server, "listening");
  await chmod(socket, 0o600);
  t.after(() => new Promise((r) => server.close(r)));
  const child = spawn(
    process.execPath,
    ["server/src/backends/agy/goal-hook-client.mjs", socket, f.token],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (b) => {
    output += b;
  });
  child.stdin.end(
    JSON.stringify({
      hookEventName: "PreInvocation",
      conversationId: "native",
      rootConversationId: "native",
    }),
  );
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(JSON.parse(output).terminationBehavior, "terminate");
  assert.equal((await f.read()).error.code, "hookUnavailable");
});

test("MCP 接受同一run的计量修订，用户修改仍使旧报告失效", async (t) => {
  const f = await fixture(t);
  const before = await f.read();
  await f.hook("PreInvocation");
  f.response("调用已完成");
  await f.hook("PostInvocation");
  assert.ok((await f.read()).revision > before.revision);
  const result = await f.runtime.report(
    "web",
    {
      goalId: before.id,
      revision: before.revision,
      status: "blocked",
      evidence: "可复核的外部阻塞",
    },
    "run",
  );
  assert.equal(result.goal.status, "blocked");
  const resumed = await f.goals.set({
    threadId: "web",
    origin: "user",
    expectedRevision: result.revision,
    status: "active",
  });
  await assert.rejects(
    f.runtime.report(
      "web",
      {
        goalId: before.id,
        revision: before.revision,
        status: "complete",
        evidence: "stale",
      },
      "run",
    ),
    /身份或修订/,
  );
  assert.equal(resumed.goal.status, "active");
});

test("后台结果更新保留创建时的原生generation", async (t) => {
  const f = await fixture(t),
    goal = await f.read();
  await f.runtime.observeBackground("web", {
    id: "old-generation",
    goalId: goal.id,
    status: "running",
  });
  await f.store.change((d) => {
    d.sessions.web.goal.nativeBinding.generation++;
  });
  await f.runtime.observeBackground("web", {
    id: "old-generation",
    goalId: goal.id,
    status: "completed",
    result: "old evidence",
  });
  const s = (await f.store.read()).sessions.web;
  assert.equal(
    s.goalBackgroundTasks["old-generation"].nativeBinding.generation,
    goal.nativeBinding.generation,
  );
  assert.equal(
    s.goal.nativeBinding.generation,
    goal.nativeBinding.generation + 1,
  );
});
