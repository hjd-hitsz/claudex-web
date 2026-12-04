import assert from "node:assert/strict";
import test from "node:test";
import { createAgentHistory } from "../src/application/agent-history.js";
const tick = () => new Promise((resolve) => setImmediate(resolve));
const item = (id, text = id) => ({
  turnId: "turn",
  item: { id, type: "agentMessage", text },
});
function fixture(respond = () => undefined) {
  const state = {
    auth: { username: "alice", expiresAt: 1 },
    connected: true,
    backends: [],
  };
  let socket = {},
    notify;
  const calls = [];
  const cache = createAgentHistory({
    get: () => state,
    connection: () => socket,
    peerLink: () => state.peer,
    onEvent: (listener) => {
      notify = listener;
    },
    rpc: async (method, params) => {
      calls.push({ method, params });
      const value = respond(method, params);
      if (value !== undefined) return value;
      if (method === "thread/items/list")
        return { data: [item("answer")], nextCursor: null };
      if (method === "thread/turns/list")
        return { data: [{ id: "turn", status: "completed" }] };
      if (method === "thread/read") return { thread: { id: params.threadId } };
      return { messages: [] };
    },
  });
  const agent = { id: "child", parentId: "parent", status: "completed" };
  return {
    state,
    calls,
    cache,
    agent,
    notify: (e) => notify(e),
    reconnect: () => {
      socket = {};
    },
  };
}
test("共享快照合并在途读取，首屏显示独立于慢元信息且卸载后仍可读", async () => {
  const delayed = Promise.withResolvers();
  const f = fixture((method) =>
    method === "thread/read" ? delayed.promise : undefined,
  );
  const a = f.cache.entry(f.agent),
    b = f.cache.entry({ ...f.agent });
  assert.equal(a, b);
  a.start();
  b.start();
  await tick();
  assert.equal(
    f.calls.filter((c) => c.method === "thread/items/list").length,
    1,
  );
  assert.equal(a.snapshot().items[0].id, "answer");
  assert.equal(a.snapshot().loading, false);
  assert.equal(a.snapshot().busy.thread, true);
  const stop = a.subscribe(() => {});
  stop();
  assert.equal(f.cache.entry(f.agent).snapshot().items[0].id, "answer");
  delayed.resolve({ thread: { id: "child" } });
  await tick();
  assert.equal(a.snapshot().thread.id, "child");
});
test("单路故障保留正文，重试只调用失败资源", async () => {
  let failing = true;
  const f = fixture((method) =>
    method === "thread/read" && failing
      ? Promise.reject(Error("原生执行端响应超时"))
      : undefined,
  );
  const a = f.cache.entry(f.agent);
  a.start();
  await tick();
  assert.match(a.snapshot().errors.thread, /超时/);
  assert.equal(a.snapshot().items.length, 1);
  failing = false;
  const start = f.calls.length;
  await a.refresh("thread");
  assert.deepEqual(
    f.calls.slice(start).map((c) => c.method),
    ["thread/read"],
  );
  assert.equal(a.snapshot().errors.thread, "");
});
test("账号、授权链接、连接代次与运行实例隔离迟到读取", async () => {
  const delayed = Promise.withResolvers();
  const f = fixture((method) =>
    method === "thread/items/list" ? delayed.promise : undefined,
  );
  const first = f.cache.entry(f.agent);
  first.start();
  await tick();
  f.reconnect();
  const second = f.cache.entry(f.agent);
  assert.notEqual(first, second);
  delayed.resolve({ data: [item("stale")] });
  await tick();
  assert.deepEqual(first.snapshot().items, []);
  assert.deepEqual(second.snapshot().items, []);
  f.state.auth.username = "bob";
  assert.notEqual(f.cache.entry(f.agent), second);
  f.state.peer = "new-authorization";
  const third = f.cache.entry(f.agent);
  f.state.backends = [{ id: "codex", historyIdentity: "new-runtime" }];
  assert.notEqual(f.cache.entry(f.agent), third);
});
test("追加复用已核对前缀，重建修订触发正文恢复，未变化修订省去正文", async () => {
  let mode = "first";
  const f = fixture((method, p) => {
    if (method !== "thread/items/list") return;
    if (mode === "first")
      return {
        data: [item("one"), item("two"), item("three")].reverse(),
        historyRevision: "v1",
      };
    if (mode === "append")
      return {
        data: [item("one"), item("two"), item("three"), item("four")].reverse(),
        historyRevision: "v2",
        historyBaseRevisions: ["v1"],
      };
    if (mode === "same") {
      assert.equal(p.knownRevision, "v2");
      return { data: [], historyRevision: "v2", notModified: true };
    }
    return {
      data: [
        item("one", "edited"),
        item("two"),
        item("three"),
        item("four"),
      ].reverse(),
      historyRevision: "v3",
      historyBaseRevisions: [],
    };
  });
  const a = f.cache.entry(f.agent);
  a.start();
  await tick();
  mode = "append";
  await a.refresh();
  assert.deepEqual(
    a.snapshot().items.map((i) => i.id),
    ["one", "two", "three", "four"],
  );
  mode = "same";
  await a.refresh();
  assert.equal(a.snapshot().items.length, 4);
  mode = "edit";
  await a.refresh();
  assert.equal(a.snapshot().items[0].text, "edited");
});

test("回退与删除撤销旧读取修订，迟到正文和元信息不会重新插入", async () => {
  const old = Promise.withResolvers();
  let reads = 0;
  const f = fixture((method) =>
    method === "thread/items/list"
      ? ++reads === 1
        ? old.promise
        : { data: [item("new-version")] }
      : undefined,
  );
  const handle = f.cache.entry(f.agent);
  handle.start();
  await tick();
  f.notify({ method: "thread/reverted", params: { threadId: "child" } });
  await tick();
  old.resolve({ data: [item("old-version")] });
  await tick();
  assert.deepEqual(
    handle.snapshot().items.map((item) => item.id),
    ["new-version"],
  );
  f.notify({ method: "thread/deleted", params: { threadId: "parent" } });
  assert.deepEqual(handle.snapshot().items, []);
  assert.match(handle.snapshot().errors.body, /删除/);
});

test("运行中快照保留已验证前缀，流式正文使用近期响应独立合并", async () => {
  let streaming = false;
  const f = fixture((method) =>
    method === "thread/items/list"
      ? {
          data: [item("three"), item("two"), item("one")],
          ...(streaming && {
            streamingMessages: [
              {
                id: "streaming",
                type: "agentMessage",
                turnId: "active",
                text: "实时内容",
              },
            ],
          }),
        }
      : undefined,
  );
  const handle = f.cache.entry(f.agent);
  handle.start();
  await tick();
  streaming = true;
  const count = f.calls.length;
  await handle.refresh();
  assert.equal(
    f.calls.slice(count).filter((call) => call.method === "thread/items/list")
      .length,
    1,
  );
  assert.equal(
    f.calls.slice(count).find((call) => call.method === "thread/items/list")
      .params.limit,
    12,
  );
  assert.deepEqual(
    handle.snapshot().items.map((item) => item.id),
    ["one", "two", "three", "streaming"],
  );
});

test("已完成详情中的新轮次启动后按修订轮询，元信息不会覆盖尚未落盘的实时轮次", async () => {
  const f = fixture();
  const handle = f.cache.entry(f.agent);
  const stop = handle.subscribe(() => {});
  try {
    handle.start();
    await tick();
    f.notify({
      method: "turn/started",
      params: {
        threadId: "child",
        turn: { id: "live-turn", status: "inProgress" },
      },
    });
    await handle.refresh("turns");
    assert.equal(handle.snapshot().turns[0].id, "live-turn");
    const count = f.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert(
      f.calls.slice(count).some((call) => call.method === "thread/items/list"),
    );
  } finally {
    stop();
  }
});
