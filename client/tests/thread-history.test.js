import test from "node:test";
import assert from "node:assert/strict";
import { readThreadHistory } from "../src/domain/thread-history.js";
import { createThreadHistoryLoader } from "../src/application/history-page.js";
import { resourceId } from "../../shared/backend-identity.mjs";

test("Claude 首屏用实时快照补齐正文前缀，旧页保留后续增量", async () => {
  const threadId = resourceId("claude", "restored");
  const turnId = "active";
  const id = "stream";
  const partial = { id, turnId, type: "agentMessage", streaming: true };
  let state = { connected: true, current: { id: threadId }, items: [] };
  const recent = Promise.withResolvers();
  const older = Promise.withResolvers();
  const loadHistory = createThreadHistoryLoader({
    rpc: (_method, { cursor, includeStreaming }) => {
      assert.equal(includeStreaming, cursor ? undefined : true);
      return cursor ? older.promise : recent.promise;
    },
    get: () => state,
    set: (patch) => (state = { ...state, ...patch }),
    transport: {},
    getConnectionRevision: () => 1,
    historyRevision: () => 1,
    opening: () => 1,
  });
  const first = Promise.withResolvers();
  const reading = loadHistory(1, { onFirstPage: first.resolve });
  state.items = [{ ...partial, text: "后半句" }];
  recent.resolve({
    data: ["active", "previous"].map((id) => ({
      item: { id, type: "userMessage" },
      turnId: id,
    })),
    streamingMessages: [
      { id, turnId, type: partial.type, text: "开头和后半句" },
    ],
    nextCursor: "older",
  });
  await first.promise;
  assert.deepEqual(state.items.at(-1), { ...partial, text: "开头和后半句" });
  const completed = {
    ...partial,
    text: "开头和后半句以及后来增量",
    streaming: false,
  };
  state.items = [...state.items.slice(0, -1), completed];
  older.resolve({ data: [], nextCursor: null });
  await reading;
  assert.deepEqual(state.items.at(-1), completed);
});

test("Claude 完整历史移除整理轮次的旧代理卡，保留分页期间的新事件", async () => {
  const ghost = {
    id: "old-summary-agent",
    turnId: "compact",
    type: "subAgentActivity",
    kind: "completed",
  };
  const currentAgent = { ...ghost, id: "current-agent" };
  const retainedAgent = { ...ghost, id: "retained-agent" };
  const marker = { id: "marker", type: "contextCompaction" };
  const receipt = { id: "answer", type: "agentMessage", text: "续接回答" };
  let state = {
    connected: true,
    current: { id: resourceId("claude", "thread") },
    items: [ghost, retainedAgent],
  };
  const older = Promise.withResolvers();
  const compacted = { item: marker, turnId: "compact" };
  const loaded = createThreadHistoryLoader({
    rpc: async (_method, { cursor }) =>
      cursor
        ? older.promise
        : {
            data: [{ item: receipt, turnId: "next" }, compacted],
            nextCursor: "older",
          },
    get: () => state,
    set: (patch) => (state = { ...state, ...patch }),
    transport: {},
    getConnectionRevision: () => 1,
    historyRevision: () => 1,
    opening: () => 1,
  });
  const first = Promise.withResolvers();
  const reading = loaded(1, { onFirstPage: first.resolve });
  await first.promise;
  assert(state.items.includes(ghost));
  state.items = [...state.items, currentAgent];
  older.resolve({
    data: [{ item: retainedAgent, turnId: "compact" }],
    nextCursor: null,
  });
  await reading;
  assert.deepEqual(
    state.items.map(({ id }) => id),
    [retainedAgent.id, marker.id, receipt.id, currentAgent.id],
  );
});

test("消息接口不支持时按完整轮次分页恢复消息与轮内顺序", async () => {
  for (const sortDirection of ["asc", "desc"]) {
    const turns = Array.from({ length: 101 }, (_, index) => ({
      id: `turn-${index}`,
      items: [
        { id: `user-${index}`, type: "userMessage" },
        { id: `answer-${index}`, type: "agentMessage" },
      ],
    }));
    const ordered = sortDirection === "desc" ? turns.toReversed() : turns;
    const calls = [];
    const items = await readThreadHistory(
      async (method, params) => {
        calls.push({ method, params });
        if (method === "thread/items/list")
          throw new Error("thread/items/list is not supported yet");
        assert.equal(method, "thread/turns/list");
        assert.equal(params.itemsView, "full");
        const offset = Number(params.cursor || 0);
        return {
          data: ordered.slice(offset, offset + params.limit),
          nextCursor: offset === 0 ? "100" : null,
        };
      },
      "legacy-thread",
      { sortDirection },
    );
    assert.deepEqual(
      items,
      turns.flatMap((turn) =>
        turn.items.map((item) => ({ ...item, turnId: turn.id })),
      ),
    );
    assert.equal(calls.length, 3);
    assert(calls.every(({ params }) => params.threadId === "legacy-thread"));
  }
});

test("连接和权限错误保留原始错误，不切换历史接口", async () => {
  let calls = 0;
  await assert.rejects(
    readThreadHistory(async () => {
      calls++;
      throw new Error("连接已断开");
    }, "offline-thread"),
    /连接已断开/,
  );
  assert.equal(calls, 1);
});

test("切换对话后忽略迟到分页与错误并停止回退请求", async () => {
  for (const fail of [false, true]) {
    let current = true;
    let calls = 0;
    const items = await readThreadHistory(
      async () => {
        calls++;
        current = false;
        if (fail) throw new Error("thread/items/list is not supported yet");
        return { data: [], nextCursor: "next" };
      },
      "stale-thread",
      { current: () => current },
    );
    assert.deepEqual(items, []);
    assert.equal(calls, 1);
  }
});

test("首屏回调先交付最近一页，后台分页保留轮内顺序与完整历史", async () => {
  for (const legacy of [false, true]) {
    let completePage;
    const firstPages = [];
    const entry = (n) => ({ item: { id: `item-${n}` }, turnId: `turn-${n}` });
    const loading = readThreadHistory(
      async (method, params) => {
        if (legacy && method === "thread/items/list")
          throw new Error("thread/items/list is not supported yet");
        const records = params.cursor ? [entry(1)] : [entry(3), entry(2)];
        const page = {
          data:
            method === "thread/turns/list"
              ? records.map(({ item, turnId }) => ({
                  id: turnId,
                  items: [item],
                }))
              : records,
          nextCursor: params.cursor ? null : "older",
        };
        if (params.cursor)
          return new Promise((resolve) => {
            completePage = () => resolve(page);
          });
        return page;
      },
      "progressive-thread",
      { onFirstPage: (items) => firstPages.push(items) },
    );
    // 让首个响应及旧接口回退完成；第二页继续保持未完成状态。
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      firstPages.map((items) => items.map((item) => item.id)),
      [["item-2", "item-3"]],
    );
    assert(completePage);
    completePage();
    assert.deepEqual(
      (await loading).map((item) => item.id),
      ["item-1", "item-2", "item-3"],
    );
    assert.equal(firstPages.length, 1);
  }
});

test("长历史首屏使用消息分页，随后按完整轮次减少串行请求", async () => {
  const calls = [];
  const items = await readThreadHistory(
    async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/items/list")
        return {
          data: [{ item: { id: "recent" }, turnId: "new" }],
          nextCursor: "items-cursor",
        };
      assert.equal(params.itemsView, "full");
      assert.equal(params.limit, 1);
      return {
        data: [
          {
            id: params.cursor ? "old" : "new",
            items: [{ id: params.cursor ? "early" : "recent" }],
          },
        ],
        nextCursor: params.cursor ? null : "turn-cursor",
      };
    },
    "long",
    { onFirstPage: (items) => assert.equal(items[0].id, "recent") },
  );
  assert.deepEqual(
    items.map((x) => x.id),
    ["early", "recent"],
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[1].params.cursor, undefined);
});

test("短轮次维持消息分页，完整轮次读取错误保留供重试", async () => {
  const calls = [];
  const first = [
    { turnId: "b", item: { id: "b" } },
    { turnId: "a", item: { id: "a" } },
  ];
  const items = await readThreadHistory(
    async (method, params) => {
      calls.push(method);
      return params.cursor
        ? { data: [{ turnId: "old", item: { id: "old" } }], nextCursor: null }
        : { data: first, nextCursor: "older" };
    },
    "short-turns",
    { onFirstPage() {} },
  );
  assert.deepEqual(calls, ["thread/items/list", "thread/items/list"]);
  assert.deepEqual(
    items.map((item) => item.id),
    ["old", "a", "b"],
  );
  await assert.rejects(
    readThreadHistory(
      async (method) => {
        if (method === "thread/items/list")
          return { data: [first[0]], nextCursor: "older" };
        throw new Error("历史读取失败");
      },
      "failed",
      { onFirstPage() {} },
    ),
    /历史读取失败/,
  );
});
