import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createNativeExecution } from "../src/backends/agy/native-execution.mjs";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { createBackendConfiguration } from "../src/backends/configuration.mjs";
import { writeFile, readFile, mkdir } from "node:fs/promises";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "agy-execution-"));
  const store = createAgyStore(root);
  const session = {
    id: "web",
    nativeId: "native",
    cwd: root,
    turns: [{ id: "user", status: "completed", items: [] }],
    nativeExecution: { cursor: 2, status: "ready" },
  };
  await store.change((data) => {
    data.sessions.web = session;
  });
  const entry = { id: "web", nativeId: "native" };
  const active = new Map(),
    pending = new Map(),
    entries = new Map([["web", entry]]),
    events = [];
  let snapshot = { status: "ready", steps: [], idle: true, fullyIdle: true };
  const native = createNativeExecution({
    store,
    active,
    pending,
    entries,
    emit: (e) => events.push(e),
    read: () => snapshot,
  });
  t.after(async () => {
    native.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    native,
    store,
    entry,
    active,
    pending,
    entries,
    events,
    root,
    set: (value) => {
      snapshot = value;
    },
    read: async () => (await store.read()).sessions.web,
  };
}
const boundary = {
  index: 3,
  type: 101,
  status: 3,
  runId: "automatic-run",
  trajectoryId: "trajectory",
  message: "native completed",
  source: "task_notification",
  startedAt: 10,
};
const answer = {
  index: 4,
  type: 15,
  status: 3,
  runId: "automatic-run",
  trajectoryId: "trajectory",
  text: "原生自动回复",
  completedAt: 12,
  hasCalls: false,
};
test("原生边界与终态建立独立 automatic 轮次，重复同步保持身份与事件幂等", async (t) => {
  const f = await fixture(t);
  f.set({
    status: "ready",
    steps: [boundary, { ...answer, status: 1, completedAt: 0 }],
    idle: false,
    fullyIdle: false,
  });
  await f.native.sync(f.entry);
  const first = await f.read();
  assert.equal(first.turns.length, 2);
  assert.equal(first.turns[1].status, "inProgress");
  assert.equal(first.turns[1].trigger, "native_background");
  assert.equal(await f.native.canRelease(f.entry), false);
  f.set({
    status: "ready",
    steps: [boundary, answer],
    idle: true,
    fullyIdle: true,
  });
  await f.native.sync(f.entry);
  const completed = await f.read();
  assert.equal(completed.turns[1].id, first.turns[1].id);
  assert.equal(completed.turns[1].status, "completed");
  assert.equal(completed.nativeExecution.cursor, 4);
  const count = f.events.length;
  await f.native.sync(f.entry);
  assert.equal(f.events.length, count);
  assert.equal(await f.native.canRelease(f.entry), true);
});
test("缺少原生边界时保留游标与同步租约，原生库不可读时继续持有", async (t) => {
  const f = await fixture(t);
  f.set({ status: "ready", steps: [answer], idle: true, fullyIdle: true });
  f.native.late(f.entry);
  await new Promise((r) => setImmediate(r));
  await f.native.sync(f.entry);
  const s = await f.read();
  assert.equal(s.nativeExecution.status, "syncing");
  assert.equal(s.nativeExecution.cursor, 2);
  assert.equal(s.turns.length, 1);
  assert.equal(await f.native.canRelease(f.entry), false);
  f.set({ status: "busy", error: "SQLITE_BUSY" });
  await f.native.sync(f.entry);
  assert.equal(await f.native.canRelease(f.entry), false);
  assert.equal((await f.read()).nativeExecution.cursor, 2);
});

test("已收集的原生自动轮次通过 run 与轨迹终态核对迟到增量并释放同步租约", async (t) => {
  const f = await fixture(t);
  f.set({
    status: "ready",
    steps: [boundary, { ...answer, trajectoryId: "trajectory" }],
    idle: true,
    fullyIdle: true,
  });
  await f.native.sync(f.entry);
  const original = await f.read();
  f.native.late(f.entry, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "\n\n原生自动回复" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await f.native.sync(f.entry);
  const current = await f.read();
  assert.equal(current.turns.length, original.turns.length);
  assert.equal(current.turns[1].id, original.turns[1].id);
  assert.equal(current.nativeExecution.status, "ready");
  assert.equal(current.nativeExecution.pendingUpdates, undefined);
  assert.equal(await f.native.canRelease(f.entry), true);
});
test("普通请求期间 SYSTEM_MESSAGE 沿用原轮次，排队输入阻止空闲释放", async (t) => {
  const f = await fixture(t);
  f.active.set("web", {
    turn: {
      id: "user",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "ordinary" }] },
      ],
    },
  });
  f.set({
    status: "ready",
    steps: [
      { ...boundary, index: 0, type: 14, inputText: "ordinary" },
      boundary,
      answer,
    ],
    idle: true,
    fullyIdle: true,
  });
  await f.native.sync(f.entry);
  assert.equal((await f.read()).turns.length, 1);
  await f.native.capture(f.entry);
  f.active.clear();
  await f.native.sync(f.entry);
  assert.equal((await f.read()).turns.length, 1);
  f.pending.set("web", "queued");
  assert.equal(await f.native.canRelease(f.entry), false);
  f.pending.clear();
  assert.equal(await f.native.canRelease(f.entry), true);
});
test("晚到工具完成更新发起轮次，自动回复恢复后保持原生执行身份", async (t) => {
  const f = await fixture(t);
  await f.store.change((data) =>
    data.sessions.web.turns[0].items.push({
      id: "tool",
      type: "mcpToolCall",
      status: "inProgress",
    }),
  );
  const tool = {
    index: 2,
    type: 132,
    status: 3,
    runId: "initial-run",
    callId: "tool",
  };
  f.set({
    status: "ready",
    steps: [tool, boundary, answer],
    idle: true,
    fullyIdle: true,
  });
  await f.native.sync(f.entry);
  let s = await f.read();
  assert.equal(s.turns[0].items[0].status, "completed");
  const id = s.turns[1].id;
  // Simulate a projection restored before its collection cursor committed.
  await f.store.change((data) => {
    data.sessions.web.nativeExecution.cursor = 2;
  });
  await f.native.sync(f.entry);
  s = await f.read();
  assert.equal(s.turns.length, 2);
  assert.equal(s.turns[1].id, id);
});
test("旧 AGY 委派选择迁至公共节点，停用 AGY 时 Codex 与 Claude 仍可读取与修改", async (t) => {
  const f = await fixture(t);
  const path = join(f.root, "backends.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 2,
      backends: [
        {
          id: "agy",
          type: "agy",
          enabled: false,
          delegates: { codex: { enabled: true }, claude: { enabled: true } },
          delegationPrompts: [
            { id: "shared", name: "公共角色", content: "共享正文" },
          ],
          delegationSourcePrompts: {
            codex: "shared",
            claude: "shared",
            agy: "shared",
          },
        },
      ],
      providers: [],
    }),
  );
  const config = createBackendConfiguration({
    configDir: f.root,
    backendsFile: path,
    upstreamUrl: "ws://127.0.0.1:8765",
    codexHome: join(f.root, "codex"),
    claudeHome: join(f.root, "claude"),
  });
  await config.read();
  const stored = JSON.parse(await readFile(path));
  assert.ok(stored.delegation.delegates.codex.enabled);
  assert.equal(stored.backends[0].delegates, undefined);
  assert.equal(stored.delegation.delegationSourcePrompts.agy, undefined);
  const shared = await config.readDelegationSettings();
  assert.ok(shared.delegates.claude.enabled);
  await config.saveDelegationSettings({
    ...shared,
    delegates: {
      ...shared.delegates,
      codex: { ...shared.delegates.codex, model: "fixture" },
    },
  });
  assert.equal(
    (await config.readDelegationSettings()).delegates.codex.model,
    "fixture",
  );
});

test("普通请求回执核对同一原生 run 的迟到增量，保留新后台执行租约", async (t) => {
  const f = await fixture(t);
  const current = {
    id: "user",
    status: "completed",
    items: [
      { type: "userMessage", content: [{ type: "text", text: "user input" }] },
    ],
  };
  f.active.set("web", { turn: current });
  const input = {
    index: 0,
    type: 14,
    inputText: "user input",
    status: 3,
    runId: "user-run",
    trajectoryId: "user-trajectory",
  };
  const result = {
    ...answer,
    index: 1,
    runId: "user-run",
    trajectoryId: "user-trajectory",
  };
  f.set({
    status: "ready",
    steps: [input, result],
    idle: true,
    fullyIdle: true,
  });
  await f.native.capture(f.entry);
  assert.equal(current.nativeExecution.runId, "user-run");
  assert.equal(current.nativeExecution.bindingEvidence.kind, "persisted_turn");
  await f.store.change((data) => {
    data.sessions.web.turns[0] = current;
  });
  f.active.clear();
  f.native.late(f.entry, {
    sessionUpdate: "usage_update",
    used: 136,
    size: 1000,
  });
  await new Promise((resolve) => setImmediate(resolve));
  await f.native.sync(f.entry);
  assert.equal((await f.read()).nativeExecution.status, "ready");
  assert.equal((await f.read()).nativeExecution.pendingUpdates, undefined);
  assert.equal(await f.native.canRelease(f.entry), true);
  f.set({
    status: "ready",
    steps: [input, result, boundary, { ...answer, status: 1, completedAt: 0 }],
    idle: false,
    fullyIdle: false,
  });
  f.native.late(f.entry, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "后台继续执行" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await f.native.sync(f.entry);
  assert.equal(await f.native.canRelease(f.entry), false);
  assert.equal((await f.read()).turns[1].status, "inProgress");
});

test("capture busy 后依据已持久输入凭据补绑，迟到 usage 自动结算", async (t) => {
  const f = await fixture(t);
  const turn = {
    id: "user",
    status: "completed",
    startedAt: 10,
    completedAt: 30,
    items: [],
  };
  f.active.set("web", { turn });
  f.set({ status: "busy", error: "SQLITE_BUSY" });
  f.native.prepare?.(f.entry, turn, [{ type: "text", text: "busy input" }]);
  if (turn.nativeInput) turn.nativeInput.submittedAt = 10;
  await f.store.change((d) => {
    d.sessions.web.turns = [turn];
  });
  await f.native.capture(f.entry);
  f.active.clear();
  f.native.late(f.entry, { sessionUpdate: "usage_update", used: 136 });
  await new Promise((r) => setImmediate(r));
  await f.native.sync(f.entry);
  assert.equal((await f.read()).nativeExecution.status, "syncing");
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [
      {
        index: 0,
        type: 14,
        status: 3,
        inputText: "busy input",
        startedAt: 11,
        runId: "busy-run",
        trajectoryId: "busy-trajectory",
      },
      {
        ...answer,
        index: 1,
        runId: "busy-run",
        trajectoryId: "busy-trajectory",
      },
    ],
  });
  await f.native.sync(f.entry);
  const saved = await f.read();
  assert.equal(saved.turns[0].nativeExecution?.runId, "busy-run");
  assert.equal(
    saved.turns[0].nativeExecution.bindingEvidence.kind,
    "submitted_input",
  );
  assert.equal(saved.nativeExecution.status, "ready");
  assert.equal(await f.native.canRelease(f.entry), true);
  console.log(
    "BUSY_CAPTURE recovered:",
    saved.nativeExecution.status,
    saved.turns[0].nativeExecution.runId,
  );
});

test("Exchange runtime document 中的旧轮次按输入和时间边界恢复，其他输入保持未绑定", async (t) => {
  const f = await fixture(t);
  const options = {
    ledgerPath: join(f.root, "exchange.sqlite"),
    backend: { id: "agy", type: "agy", stateDir: f.root },
  };
  const durable = createAgyStore(join(f.root, "durable"), options);
  const old = {
    id: "web",
    nativeId: "native",
    turns: [
      {
        id: "older",
        status: "completed",
        startedAt: 1,
        completedAt: 4,
        items: [
          {
            type: "userMessage",
            content: [{ type: "text", text: "same input" }],
          },
        ],
      },
      {
        id: "target",
        status: "completed",
        startedAt: 10,
        completedAt: 20,
        items: [
          {
            type: "userMessage",
            content: [{ type: "text", text: "same input" }],
          },
        ],
      },
      {
        id: "unmatched",
        status: "completed",
        startedAt: 21,
        completedAt: 30,
        items: [
          {
            type: "userMessage",
            content: [{ type: "text", text: "different input" }],
          },
        ],
      },
    ],
    nativeExecution: { status: "syncing", cursor: 3 },
  };
  await durable.change((d) => {
    d.sessions.web = old;
  });
  await durable.close();
  const reopened = createAgyStore(join(f.root, "durable"), options);
  const entry = { id: "web", nativeId: "native", unsynced: true };
  const native = createNativeExecution({
    store: reopened,
    active: new Map(),
    pending: new Map(),
    entries: new Map([["web", entry]]),
    emit() {},
    read: () => ({
      status: "ready",
      idle: true,
      fullyIdle: true,
      steps: [
        {
          type: 14,
          index: 0,
          status: 3,
          inputText: "same input",
          startedAt: 2,
          runId: "old",
          trajectoryId: "old-t",
        },
        { ...answer, index: 1, runId: "old", trajectoryId: "old-t" },
        {
          type: 14,
          index: 2,
          status: 3,
          inputText: "same input",
          startedAt: 11,
          runId: "target",
          trajectoryId: "target-t",
        },
        { ...answer, index: 3, runId: "target", trajectoryId: "target-t" },
      ],
    }),
  });
  t.after(async () => {
    native.close();
    await reopened.close();
  });
  await native.sync(entry);
  const saved = (await reopened.read()).sessions.web;
  assert.equal(saved.turns[0].nativeExecution?.runId, "old");
  assert.equal(saved.turns[1].nativeExecution?.runId, "target");
  assert.equal(saved.turns[2].nativeExecution, undefined);
  assert.equal(saved.nativeExecution.status, "ready");
  assert.equal(await native.canRelease(entry), true);
  console.log(
    "EXCHANGE_REPAIR:",
    saved.turns.map((t) => [t.id, t.nativeExecution?.runId]),
  );
});

for (const failed of [false, true])
  test(`已越过 cursor 的 automatic 轮次结算为 ${failed ? "failed" : "completed"}`, async (t) => {
    const f = await fixture(t);
    await f.store.change((d) => {
      d.sessions.web.nativeExecution = { cursor: 4, status: "syncing" };
      d.sessions.web.turns.push({
        id: "automatic",
        automatic: true,
        status: "inProgress",
        items: [],
        nativeExecution: {
          runId: boundary.runId,
          trajectoryId: boundary.trajectoryId,
        },
      });
    });
    f.entry.unsynced = true;
    f.set({
      status: "ready",
      idle: true,
      fullyIdle: true,
      steps: [boundary, { ...answer, status: failed ? 4 : 3 }],
    });
    await f.native.sync(f.entry);
    const saved = await f.read();
    assert.equal(saved.turns[1].status, failed ? "failed" : "completed");
    assert.equal(saved.nativeExecution.status, "ready");
    assert.equal(
      f.events.filter((e) => e.method === "turn/completed").length,
      1,
    );
    assert.equal(await f.native.canRelease(f.entry), true);
  });

test("策略挂起 automatic 轮次发布 interrupted 结束事件且幂等", async (t) => {
  const f = await fixture(t);
  await f.store.change((d) => {
    d.sessions.web.goalNativeGate = { nativeId: "native", throughIndex: 4 };
  });
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: false,
    steps: [boundary, answer],
  });
  await f.native.sync(f.entry);
  assert.equal((await f.read()).turns[1].status, "interrupted");
  assert.equal(
    f.events.find((e) => e.method === "turn/completed")?.params.turn.status,
    "interrupted",
  );
  const count = f.events.length;
  await f.native.sync(f.entry);
  assert.equal(f.events.length, count);
  assert.equal(await f.native.canRelease(f.entry), true);
});

test("重启后缺失绑定且输入不匹配时保留同步，未建立 ACP 连接也能刷新修复", async (t) => {
  const f = await fixture(t);
  f.entries.clear();
  await f.store.change((d) => {
    d.sessions.web.turns[0].items = [
      { type: "userMessage", content: [{ type: "text", text: "expected" }] },
    ];
    d.sessions.web.nativeExecution.status = "syncing";
  });
  const input = {
    type: 14,
    index: 0,
    status: 3,
    runId: "user",
    trajectoryId: "user-t",
    inputText: "other",
  };
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [
      input,
      { ...answer, index: 1, runId: "user", trajectoryId: "user-t" },
    ],
  });
  await f.native.refresh("web");
  assert.equal((await f.read()).nativeExecution.status, "syncing");
  assert.equal((await f.read()).turns[0].nativeExecution, undefined);
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [
      { ...input, inputText: "expected" },
      { ...answer, index: 1, runId: "user", trajectoryId: "user-t" },
    ],
  });
  await f.native.refresh("web");
  assert.equal((await f.read()).nativeExecution.status, "ready");
  assert.equal((await f.read()).turns[0].nativeExecution.runId, "user");
});

test("daemon MCP 回调携带核实的目标run，较新的普通输入边界隔离目标", async (t) => {
  const { createAgyExecutionBridge } =
    await import("../src/backends/agy/execution-bridge.mjs");
  const f = await fixture(t);
  const rootInput = {
    type: 14,
    index: 0,
    runId: "goal-native-run",
    trajectoryId: "goal-traj",
    status: 3,
  };
  await f.store.change((d) => {
    const s = d.sessions.web;
    s.goal = {
      id: "g",
      status: "active",
      nativeBinding: { nativeId: "native", generation: 1 },
    };
    s.goalRuns = { user: { goalId: "g", nativeBinding: s.goal.nativeBinding } };
    s.turns[0].nativeExecution = {
      runId: rootInput.runId,
      trajectoryId: rootInput.trajectoryId,
    };
  });
  f.set({
    status: "ready",
    idle: false,
    fullyIdle: false,
    steps: [rootInput, boundary, { ...answer, status: 1 }],
  });
  const sessions = {
    active: f.active,
    native: f.native,
    tokens: new Map([["token", f.entry]]),
  };
  const reports = [];
  const bridge = createAgyExecutionBridge({
    store: f.store,
    sessions: () => sessions,
    goals: () => ({ get: async () => ({}) }),
    goalRuntime: () => ({
      report: async (...args) => {
        reports.push(args);
        return { accepted: true };
      },
    }),
  });
  for (const status of ["complete", "blocked"])
    assert.deepEqual(
      await bridge.invoke({
        token: "token",
        tool: "update_goal",
        input: { status },
      }),
      { accepted: true },
    );
  assert.equal(reports[0][2], "user");
  assert.equal(reports[1][2], "user");
  const saved = await f.read();
  assert.equal(saved.turns.at(-1).goalBindingEvidence.inputIndex, 0);
  // A new ordinary native input has no goal owner, even with an old active goal.
  f.set({
    status: "ready",
    idle: false,
    fullyIdle: false,
    steps: [
      rootInput,
      { ...rootInput, index: 2, runId: "ordinary", trajectoryId: "ordinary-t" },
      { ...boundary, index: 5, runId: "ordinary-auto" },
      { ...answer, index: 6, runId: "ordinary-auto", status: 1 },
    ],
  });
  await bridge.invoke({
    token: "token",
    tool: "update_goal",
    input: { status: "complete" },
  });
  assert.equal(reports.at(-1)[2], undefined);
  console.log(
    "DAEMON_MCP: complete/blocked goalRunId=user; newer ordinary input goalRunId=undefined",
  );
});

test("syncing 无ACP entry的目标自动轮次按输入凭据补绑并结算", async (t) => {
  const f = await fixture(t);
  f.entries.clear();
  const turn = {
    id: "goal-run",
    automatic: true,
    status: "inProgress",
    items: [],
  };
  f.native.prepare(f.entry, turn, [{ type: "text", text: "GOAL_AUDIT" }]);
  await f.store.change((d) => {
    d.sessions.web.turns = [turn];
    d.sessions.web.nativeExecution = { status: "syncing", cursor: -1 };
  });
  const input = {
    type: 14,
    index: 0,
    status: 3,
    inputText: "GOAL_AUDIT",
    runId: "native-goal-run",
    trajectoryId: "native-goal-trajectory",
    startedAt: turn.nativeInput.submittedAt + 0.01,
  };
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [
      input,
      {
        ...answer,
        index: 1,
        runId: input.runId,
        trajectoryId: input.trajectoryId,
      },
    ],
  });
  await f.native.refresh("web");
  const saved = await f.read();
  assert.equal(saved.nativeExecution.status, "ready");
  assert.equal(saved.turns[0].status, "completed");
  assert.equal(saved.turns[0].nativeExecution.runId, input.runId);
  assert.equal(
    saved.turns[0].nativeExecution.bindingEvidence.turnId,
    "goal-run",
  );
  console.log(
    "DETACHED_RECOVERY: syncing/inProgress -> ready/completed; exact input receipt and trajectory",
  );
});

test("已取消步骤的 automatic 轮次与迟到增量均正确结算，不再卡在同步状态", async (t) => {
  const f = await fixture(t);
  const cancelledTool = {
    index: 4,
    type: 132,
    status: 6,
    runId: boundary.runId,
    trajectoryId: boundary.trajectoryId,
    callId: "call-cancelled",
    tool: "run_command",
    taskId: "native/task-4",
    arguments: { CommandLine: "find /", toolSummary: "已取消命令" },
    startedAt: 11,
    completedAt: 13,
  };
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [boundary, cancelledTool],
  });
  await f.native.sync(f.entry);
  let saved = await f.read();
  assert.equal(saved.turns[1].status, "interrupted");
  assert.equal(saved.turns[1].items[0].status, "failed");
  assert.equal(saved.nativeTasks["native/task-4"].status, "cancelled");
  assert.equal(saved.nativeExecution.status, "ready");
  assert.equal(await f.native.canRelease(f.entry), true);

  // Earlier cancelled background command followed by completed final response
  const nextBoundary = {
    ...boundary,
    index: 5,
    runId: "automatic-run-2",
  };
  const nextCancelled = {
    ...cancelledTool,
    index: 6,
    runId: nextBoundary.runId,
    callId: "call-cancelled-2",
    taskId: "native/task-6",
  };
  const nextAnswer = {
    ...answer,
    index: 7,
    runId: nextBoundary.runId,
    completedAt: 16,
  };
  f.set({
    status: "ready",
    idle: true,
    fullyIdle: true,
    steps: [boundary, cancelledTool, nextBoundary, nextCancelled, nextAnswer],
  });
  f.native.late(f.entry, {
    sessionUpdate: "tool_call_update",
    toolCallId: nextCancelled.callId,
    status: "failed",
  });
  await new Promise((resolve) => setImmediate(resolve));
  await f.native.sync(f.entry);
  saved = await f.read();
  assert.equal(saved.turns[2].status, "completed");
  assert.equal(saved.turns[2].items[0].status, "failed");
  assert.equal(saved.nativeTasks["native/task-6"].status, "cancelled");
  assert.equal(saved.nativeExecution.status, "ready");
  assert.equal(saved.nativeExecution.pendingUpdates, undefined);
  assert.equal(await f.native.canRelease(f.entry), true);
});

test("无活跃提示轮次时 interrupt 触发 ACP session/cancel 或离线状态刷新", async (t) => {
  const { createAcpSessions } =
    await import("../src/backends/agy/acp-session.mjs");
  const root = await mkdtemp(join(tmpdir(), "agy-interrupt-"));
  const store = createAgyStore(root);
  t.after(() => rm(root, { recursive: true, force: true }));
  await store.change((d) => {
    d.sessions.web = {
      id: "web",
      nativeId: "native",
      cwd: root,
      turns: [],
      nativeExecution: { status: "syncing", cursor: -1 },
    };
  });
  const calls = [];
  let client;
  const sessions = createAcpSessions({
    store,
    getBackend: () => ({ stateDir: root, proxy: null }),
    socket: join(root, "worker.sock"),
    execution: { prepareMcp: async () => {} },
    emit() {},
    createClient() {
      client = {
        pid: 99999,
        closed: false,
        exited: new Promise(() => {}),
        close() {
          this.closed = true;
        },
        async call(method, params) {
          calls.push({ method, params });
          if (method === "initialize")
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: {} } },
            };
          if (method === "session/resume") return {};
          return {};
        },
      };
      return client;
    },
  });
  t.after(() => sessions.close());

  await sessions.open({ id: "web", nativeId: "native", cwd: root });
  sessions.interrupt("web");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    calls.filter((c) => c.method === "session/cancel"),
    [{ method: "session/cancel", params: { sessionId: "native" } }],
  );

  // Detached session without open ACP entry: interrupt refreshes native state.
  sessions.discard("web");
  let refreshed = false;
  const originalRefresh = sessions.native.refresh;
  sessions.native.refresh = async (id) => {
    refreshed = id === "web";
    return originalRefresh(id);
  };
  sessions.interrupt("web");
  assert.equal(refreshed, true);
});
