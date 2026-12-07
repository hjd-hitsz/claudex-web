import test from "node:test";
import assert from "node:assert/strict";
import { createNotifications } from "../src/application/notifications.js";
import { createEvents } from "../src/application/events.js";

const successfulTurn = { id: "one", status: "completed" };
const idleSnapshot = { complete: true, activities: [] };

function fixture() {
  let state = {
    auth: { authenticated: true, username: "demo" },
    connected: true,
    booting: false,
    threads: [
      { id: "a", name: "核对构建" },
      { id: "b", name: "检查界面" },
    ],
    current: null,
    active: {},
    compactions: {},
    turns: {},
    turnTimings: {},
  };
  let status = { supported: true, enabled: false, permission: "default" };
  const sent = [];
  const claimed = new Set();
  const opened = [];
  const subscribers = new Set();
  let callbacks;
  let unlistened = false;
  const get = () => state;
  const set = (patch) => {
    state = { ...state, ...patch };
    for (const listener of subscribers) listener();
  };
  const browser = {
    status: () => ({ ...status }),
    enable: async () => {
      status = { ...status, enabled: true, permission: "granted" };
    },
    disable: () => {
      status.enabled = false;
    },
    show: async (notification) => {
      if (!notification.current() || claimed.has(notification.key)) return;
      claimed.add(notification.key);
      sent.push(notification);
    },
    listen: (listeners) => {
      callbacks = listeners;
      return () => {
        unlistened = true;
      };
    },
  };
  const rpc = { call: async () => idleSnapshot };
  const notifications = createNotifications({
    get,
    set,
    subscribe: (listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    navigation: { openThread: (id) => opened.push(id) },
    browser,
    rpc: (method) => {
      assert.equal(method, "lan/conversations/activity");
      return rpc.call();
    },
  });
  return {
    get,
    set,
    browser,
    rpc,
    notifications,
    sent,
    opened,
    subscribers,
    updateStatus: (patch) => Object.assign(status, patch),
    get callbacks() {
      return callbacks;
    },
    get unlistened() {
      return unlistened;
    },
  };
}

test("通知由主动开启控制，成功轮次携带标题、所属对话及唯一去重键", async () => {
  const f = fixture();
  const turn = successfulTurn;
  await f.notifications.completed("a", turn);
  assert.equal(f.sent.length, 0);
  await f.notifications.setEnabled(true);
  await f.notifications.completed("a", { ...turn, status: "failed" });
  await f.notifications.completed("a", { ...turn, status: "interrupted" });
  assert.equal(f.sent.length, 0);
  await f.notifications.completed("a", turn);
  await f.notifications.completed("b", turn);
  assert.deepEqual(
    f.sent.map((n) => [n.title, n.threadId, n.key]),
    [
      ["核对构建", "a", JSON.stringify(["demo", "a", "one"])],
      ["检查界面", "b", JSON.stringify(["demo", "b", "one"])],
    ],
  );
  await f.notifications.setEnabled(false);
  assert.equal(f.sent[0].current(), false, "关闭使异步发送失效");
  await f.notifications.completed("a", { ...turn, id: "two" });
  assert.equal(f.sent.length, 2);
});

test("成功轮次等待同一对话的所有终端，第二个对话可独立提醒", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  let running = 2;
  f.rpc.call = async () =>
    running
      ? { complete: true, activities: [{ threadId: "a", background: true }] }
      : idleSnapshot;
  await f.notifications.setEnabled(true);
  await f.notifications.completed("a", successfulTurn);
  await f.notifications.completed("a", successfulTurn);
  await f.notifications.completed("b", successfulTurn);
  assert.deepEqual(
    f.sent.map((n) => n.threadId),
    ["b"],
  );
  running--;
  t.mock.timers.tick(1500);
  await Promise.resolve();
  assert.deepEqual(
    f.sent.map((n) => n.threadId),
    ["b"],
  );
  running--;
  t.mock.timers.tick(1500);
  await Promise.resolve();
  assert.deepEqual(
    f.sent.map((n) => n.threadId),
    ["b", "a"],
  );
  t.mock.timers.tick(3000);
  await f.notifications.completed("a", successfulTurn);
  assert.deepEqual(
    f.sent.map((n) => n.threadId),
    ["b", "a"],
  );
});

test("终端读取失败后重新核对，重连后确认空闲才提醒", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  let reads = 0;
  f.rpc.call = async () => {
    if (++reads === 1) throw new Error("状态读取超时");
    if (reads === 2) return { ...idleSnapshot, complete: false };
    return idleSnapshot;
  };
  await f.notifications.setEnabled(true);
  await f.notifications.completed("a", successfulTurn);
  f.set({ connected: false });
  t.mock.timers.tick(1500);
  assert.equal(reads, 1);
  assert.equal(f.sent.length, 0);
  f.set({ connected: true });
  t.mock.timers.tick(1500);
  await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(f.sent.length, 0);
  t.mock.timers.tick(1500);
  await Promise.resolve();
  assert.equal(reads, 3);
  assert.equal(f.sent.length, 1);
});

test("终端失败或超时后，委派结果尚在回投时继续等待", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  let activities = ["a", "b"].map((threadId) => ({
    threadId,
    status: "delegating",
    background: true,
    delegating: true,
  }));
  f.rpc.call = async () => ({ complete: true, activities });
  await f.notifications.setEnabled(true);
  await f.notifications.completed("a", successfulTurn);
  await f.notifications.completed("b", successfulTurn);
  // The manager drops the background flag for both failed and timed-out jobs.
  activities = activities.map((entry) => ({ ...entry, background: false }));
  t.mock.timers.tick(1500);
  await Promise.resolve();
  assert.equal(f.sent.length, 0);
  activities = [];
  t.mock.timers.tick(1500);
  await Promise.resolve();
  assert.deepEqual(
    f.sent.map((n) => n.threadId),
    ["a", "b"],
  );
});

test("终端结束触发模型续跑时，迟到的空闲结果让位于新轮次", async (t) => {
  const f = fixture();
  t.after(f.notifications.start());
  const reading = Promise.withResolvers();
  f.rpc.call = () => reading.promise;
  await f.notifications.setEnabled(true);
  const waiting = f.notifications.completed("a", successfulTurn);
  f.set({ active: { a: "follow-up" } });
  reading.resolve(idleSnapshot);
  await waiting;
  assert.equal(f.sent.length, 0);
  f.set({ active: {} });
  await f.notifications.completed("a", {
    ...successfulTurn,
    id: "follow-up",
  });
  assert.deepEqual(
    f.sent.map((n) => n.key),
    [JSON.stringify(["demo", "a", "follow-up"])],
  );
});

test("注销或卸载清理待提醒轮次", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const cleanup = f.notifications.start();
  let reads = 0;
  f.rpc.call = async () => {
    reads++;
    return { ...idleSnapshot, complete: false };
  };
  await f.notifications.setEnabled(true);
  await f.notifications.completed("a", successfulTurn);
  f.set({ auth: { authenticated: false } });
  f.set({ auth: { authenticated: true, username: "demo" } });
  t.mock.timers.tick(1500);
  assert.equal(reads, 1);
  await f.notifications.completed("a", successfulTurn);
  cleanup();
  t.mock.timers.tick(1500);
  assert.equal(reads, 2);
  assert.equal(f.sent.length, 0);
});

test("通知权限、存储和展示错误留在设置状态中，登出隔离迟到操作", async () => {
  const f = fixture();
  f.browser.enable = async () => {
    throw new Error("授权失败");
  };
  await f.notifications.setEnabled(true);
  assert.equal(f.get().notifications.error, "授权失败");
  f.updateStatus({ enabled: true, permission: "denied" });
  await f.notifications.completed("a", { id: "one", status: "completed" });
  assert.equal(f.sent.length, 0);
  assert.equal(f.get().notifications.permission, "denied");
  f.updateStatus({ permission: "granted" });
  f.browser.show = async () => {
    throw new Error("存储不可用");
  };
  await f.notifications.completed("a", { id: "two", status: "completed" });
  assert.equal(f.get().notifications.error, "存储不可用");
  f.browser.show = async (notification) => {
    f.set({ auth: { authenticated: false } });
    assert.equal(notification.current(), false);
    throw new Error("旧请求失败");
  };
  await f.notifications.completed("a", { id: "three", status: "completed" });
  assert.equal(f.get().notifications.error, "存储不可用");
});

test("权限变化早于授权完成时仍同步开关；点击等待初始化并清理生命周期", async () => {
  const f = fixture();
  const cleanup = f.notifications.start();
  f.browser.enable = async () => {
    f.updateStatus({ permission: "granted" });
    f.callbacks.refresh();
    f.updateStatus({ enabled: true });
  };
  await f.notifications.setEnabled(true);
  assert.equal(f.get().notifications.enabled, true);
  f.set({ connected: false, booting: true });
  f.callbacks.open({ threadId: "b", username: "demo" });
  assert.deepEqual(f.opened, []);
  f.set({ connected: true, booting: false });
  await Promise.resolve();
  assert.deepEqual(f.opened, ["b"]);
  f.callbacks.open({ threadId: "a", username: "other" });
  await Promise.resolve();
  assert.deepEqual(f.opened, ["b"]);
  f.set({ auth: null });
  f.callbacks.open({ threadId: "a", username: "demo" });
  f.set({ auth: { authenticated: true, username: "demo" } });
  await Promise.resolve();
  assert.deepEqual(f.opened, ["b", "a"]);
  cleanup();
  assert.equal(f.subscribers.size, 0);
  assert.equal(f.unlistened, true);
});

test("搜索列表外的完成任务通过只读接口读取真实标题", async () => {
  const f = fixture();
  const sent = [];
  const notifications = createNotifications({
    get: f.get,
    set: f.set,
    browser: {
      ...f.browser,
      status: () => ({ supported: true, enabled: true, permission: "granted" }),
      show: async (notification) => sent.push(notification),
    },
    rpc: async (method, params) => {
      if (method === "lan/conversations/activity") return idleSnapshot;
      assert.equal(method, "thread/read");
      assert.deepEqual(params, { threadId: "hidden", includeTurns: false });
      return { thread: { id: "hidden", name: "搜索结果以外的任务" } };
    },
  });
  await notifications.completed("hidden", { id: "turn", status: "completed" });
  assert.equal(sent[0].title, "搜索结果以外的任务");
});

test("只有实际活动轮次完成触发通知，历史、重复完成与手动整理保持安静", async () => {
  const f = fixture();
  const calls = [];
  const events = createEvents({
    get: f.get,
    set: f.set,
    records: {
      turnRevisions: new Map(),
      recordTurnTimings() {},
      recordThreadActivity() {},
    },
    catalog: { loadThreads: async () => {} },
    account: { refreshUsage() {} },
    notifications: { completed: (...args) => calls.push(args) },
  });
  const completed = (id) =>
    events.handle({
      method: "turn/completed",
      params: { threadId: "a", turn: { id, status: "completed" } },
    });
  completed("historical");
  assert.equal(calls.length, 0);
  events.handle({
    method: "turn/started",
    params: { threadId: "a", turn: { id: "live" } },
  });
  completed("live");
  completed("live");
  assert.equal(calls.length, 1);
  f.set({
    active: { a: "compact" },
    compactions: { a: { turnId: "compact", status: "running" } },
  });
  completed("compact");
  assert.equal(calls.length, 1);
});

test("子代理完成不发送系统通知", async () => {
  const f = fixture();
  await f.notifications.setEnabled(true);
  f.set({
    threads: [
      {
        id: "child",
        source: { subAgent: { thread_spawn: { parent_thread_id: "a" } } },
      },
    ],
  });
  await f.notifications.completed("child", { id: "done", status: "completed" });
  assert.equal(f.sent.length, 0);
});

test("AGY 完成事实在 active 清空或同步占位时幂等写完成点，阅读后重放保持已读", async () => {
  for (const active of [{}, { "backend:agy:demo": "native-sync:native" }]) {
    const f = fixture();
    const id = "backend:agy:demo";
    const calls = [];
    f.set({ active, unreadCompletions: {} });
    const events = createEvents({
      get: f.get,
      set: f.set,
      records: {
        turnRevisions: new Map(),
        recordTurnTimings() {},
        recordThreadActivity() {},
      },
      catalog: { loadThreads: async () => {} },
      account: { refreshUsage() {} },
      notifications: { completed: (...args) => calls.push(args) },
    });
    const event = {
      method: "turn/completed",
      params: { threadId: id, turn: successfulTurn },
    };
    events.handle(event);
    assert.equal(f.get().unreadCompletions[id], successfulTurn.id);
    assert.equal(calls.length, 1);
    f.set({ current: { id }, unreadCompletions: {} });
    events.handle(event);
    f.set({ current: null });
    events.handle(event);
    assert.equal(f.get().unreadCompletions[id], undefined);
    assert.equal(calls.length, 1);
  }
});

test("完成通知等待空闲时保留同一轮次和 native-sync 占位候选", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const turnId of [successfulTurn.id, "native-sync:native"]) {
    const f = fixture();
    const stop = f.notifications.start();
    let idle = false;
    f.rpc.call = async () =>
      idle
        ? idleSnapshot
        : { complete: true, activities: [{ threadId: "a", turnId }] };
    await f.notifications.setEnabled(true);
    await f.notifications.completed("a", successfulTurn);
    f.set({ active: { a: turnId } });
    t.mock.timers.tick(1500);
    await new Promise((r) => setImmediate(r));
    assert.equal(f.sent.length, 0);
    idle = true;
    f.set({ active: {} });
    t.mock.timers.tick(1500);
    await new Promise((r) => setImmediate(r));
    assert.equal(f.sent.length, 1);
    await f.notifications.completed("a", successfulTurn);
    assert.equal(f.sent.length, 1);
    stop();
  }
});
