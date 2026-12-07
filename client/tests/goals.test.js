import test from "node:test";
import assert from "node:assert/strict";
import { createGoals } from "../src/application/goals.js";
function fixture(rpc) {
  let state = {
    connected: true,
    current: { id: "a" },
    goals: {},
    goalErrors: {},
    goalBusy: {},
    compactions: {},
    draft: "完成测试",
    attachments: [],
  };
  let notify;
  const controller = createGoals({
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    rpc,
    navigation: { ensureThread: async () => state.current },
    onEvent: (listener) => {
      notify = listener;
    },
  });
  return {
    controller,
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    notify: (event) => notify(event),
  };
}
test("实时目标通知优先于迟到读取，其他对话按 ID 保存", async () => {
  let finish;
  const f = fixture(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const read = f.controller.refreshGoal();
  f.notify({
    method: "thread/goal/updated",
    params: { threadId: "a", goal: { status: "complete" } },
  });
  f.set({ current: { id: "b" } });
  finish({ goal: { status: "active" } });
  await read;
  assert.equal(f.get().goals.a.status, "complete");
  assert.equal(f.get().goals.b, undefined);
});
test("保存串行、重复点击只提交一次，通知优先于保存响应", async () => {
  let finish,
    calls = 0;
  const f = fixture(() => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const save = f.controller.updateGoal("a", { status: "active" });
  assert.equal(await f.controller.updateGoal("a", { status: "paused" }), false);
  f.notify({
    method: "thread/goal/updated",
    params: { threadId: "a", goal: { status: "paused" } },
  });
  finish({ goal: { status: "active" } });
  await save;
  assert.equal(calls, 1);
  assert.equal(f.get().goals.a.status, "paused");
  assert.equal(f.get().goalBusy.a, false);
});
test("失败保留目标输入和附件，允许重试", async () => {
  let fail = true;
  const f = fixture(async () => {
    if (fail) throw new Error("保存失败");
    return { goal: { objective: "完成测试" } };
  });
  f.set({ goalMode: true });
  await assert.rejects(f.controller.submitGoal(), /保存失败/);
  assert.equal(f.get().draft, "完成测试");
  assert.equal(f.get().goalMode, true);
  fail = false;
  globalThis.localStorage = { removeItem() {} };
  assert.equal(await f.controller.submitGoal(), true);
  assert.equal(f.get().draft, "");
  assert.equal(f.get().goalMode, false);
});
test("已有目标在替换前展示确认，取消保留输入", async () => {
  const f = fixture(() => {
    throw new Error("确认前禁止写入");
  });
  f.set({ goals: { a: { objective: "旧目标" } } });
  assert.equal(await f.controller.submitGoal(), false);
  assert.equal(f.get().modal.view, "goal-replace");
  assert.equal(f.get().draft, "完成测试");
});
test("读取失败保留已取得目标并显示实际错误", async () => {
  const f = fixture(async () => {
    throw new Error("连接失败");
  });
  f.set({ goals: { a: { objective: "旧目标" } } });
  await f.controller.refreshGoal();
  assert.equal(f.get().goals.a.objective, "旧目标");
  assert.equal(f.get().goalErrors.a, "连接失败");
});

test("AGY 保存携带 CAS，冲突读取当前目标并保留正文草稿", async () => {
  let request;
  const f = fixture(async (_method, params) => {
    request = params;
    return {
      conflict: true,
      revision: 3,
      goal: { id: "goal", revision: 3, objective: "另一页面" },
      error: { message: "目标已在另一页面更新" },
    };
  });
  f.set({
    current: { id: "backend:agy:web" },
    goals: {
      "backend:agy:web": { id: "goal", revision: 2, objective: "原目标" },
    },
  });
  await assert.rejects(
    f.controller.updateGoal("backend:agy:web", { objective: "我的草稿" }),
    /另一页面/,
  );
  assert.equal(request.expectedRevision, 2);
  assert.equal(request.expectedGoalId, "goal");
  assert.ok(request.mutationId);
  assert.equal(f.get().goals["backend:agy:web"].revision, 3);
  assert.equal(f.get().draft, "完成测试");
});

test("clear tombstone 阻止迟到旧通知，替换目标明确标记 replace", async () => {
  let request;
  const f = fixture(async (_method, params) => {
    request = params;
    return { goal: { id: "new", revision: 5 }, revision: 5 };
  });
  const id = "backend:agy:web";
  f.set({ current: { id }, goals: { [id]: { id: "old", revision: 2 } } });
  f.notify({
    method: "thread/goal/cleared",
    params: { threadId: id, goal: null, revision: 3 },
  });
  f.notify({
    method: "thread/goal/updated",
    params: {
      threadId: id,
      goal: { id: "old", revision: 2, status: "complete" },
      revision: 2,
    },
  });
  assert.equal(f.get().goals[id], null);
  f.notify({
    method: "thread/goal/updated",
    params: { threadId: id, goal: { id: "another", revision: 4 }, revision: 4 },
  });
  globalThis.localStorage = { removeItem() {} };
  await f.controller.submitGoal(true);
  assert.equal(request.replace, true);
  assert.equal(request.expectedRevision, 4);
});

test("清除后的空目标保存携带 tombstone 修订", async () => {
  let request;
  const f = fixture(async (_method, params) => {
    request = params;
    return { goal: { id: "fresh", revision: 8 }, revision: 8 };
  });
  const id = "backend:agy:empty";
  f.set({ current: { id } });
  f.notify({
    method: "thread/goal/cleared",
    params: { threadId: id, goal: null, revision: 7 },
  });
  await f.controller.updateGoal(id, { objective: "新目标" });
  assert.equal(request.expectedRevision, 7);
  assert.equal(request.expectedGoalId, null);
});
