// 隔离传输持续产生增量，首屏携带已到达的原生形状思考摘要。
export function streamSwitchFixture() {
  localStorage.clear();
  localStorage.setItem("cx-projects", JSON.stringify(["/demo/stream"]));
  const threads = ["idle", "stream", "long"].map((id) => ({
    id,
    name: { idle: "对话 B", stream: "流式对话 A", long: "长历史流式对话 A" }[
      id
    ],
    cwd: "/demo/stream",
    createdAt: 1,
    updatedAt: 1,
    status: { type: id === "idle" ? "idle" : "active" },
  }));
  const thought = Array.from(
    { length: 1800 },
    (_, i) =>
      `第 ${i + 1} 段：核对 **历史接续**、实时增量和工作区状态。\n\n- 保留已有输出\n- 验证操作响应\n\n`,
  ).join("");
  const streams = Object.fromEntries(
    ["stream", "long"].map((id) => [
      id,
      {
        id: `${id}-thought`,
        turnId: `${id}-turn`,
        type: "reasoning",
        summary: [{ title: "思考", text: thought }],
      },
    ]),
  );
  const histories = Object.fromEntries(
    threads.map(({ id }) => [
      id,
      Array.from({ length: id === "long" ? 12 : 1 }, (_, n) => ({
        id: n === (id === "long" ? 11 : 0) ? `${id}-turn` : `${id}-old-${n}`,
        status:
          n === (id === "long" ? 11 : 0) && id !== "idle"
            ? "inProgress"
            : "completed",
        items: [
          {
            id: `${id}-user-${n}`,
            type: "userMessage",
            content: [{ type: "text", text: `请验证切换与流式输出 ${n + 1}` }],
          },
          ...Array.from({ length: id === "long" ? 105 : 0 }, (_, i) => ({
            id: `${id}-command-${n}-${i}`,
            type: "commandExecution",
            command: "npm test",
            status: "completed",
            aggregatedOutput: "隔离的历史输出\n".repeat(30),
          })),
          ...(id === "idle"
            ? [
                {
                  id: "idle-answer",
                  type: "agentMessage",
                  text: "对话 B 的内容。对话 A 正在后台输出。",
                },
              ]
            : []),
        ],
      })),
    ]),
  );
  const data = (window.streamFixture = {
    requests: [],
    commits: 0,
    markdownRenders: 0,
    deltas: 0,
    longTasks: [],
    answers: {},
    answer(id, delta) {
      const item = (this.answers[id] ??= {
        id: `${id}-answer`,
        turnId: `${id}-turn`,
        type: "agentMessage",
        text: "",
      });
      item.text += delta;
      this.emit("item/agentMessage/delta", {
        threadId: id,
        turnId: item.turnId,
        itemId: item.id,
        delta,
      });
    },
    streams,
    histories,
    pending: [],
    holdOlder: true,
    release() {
      this.holdOlder = false;
      this.pending.splice(0).forEach((f) => f());
    },
    emit(method, params) {
      this.socket.onmessage({ data: JSON.stringify({ method, params }) });
    },
    burst(id, count = 40) {
      for (let n = 0; n < count; n++) {
        const delta = `继续核验第 ${++this.deltas} 个增量。\n\n`;
        streams[id].summary[0].text += delta;
        this.emit("item/reasoning/summaryTextDelta", {
          threadId: id,
          turnId: `${id}-turn`,
          itemId: `${id}-thought`,
          summaryIndex: 0,
          summaryTitle: "思考",
          delta,
        });
      }
    },
  });
  new PerformanceObserver((list) =>
    data.longTasks.push(
      ...list
        .getEntries()
        .map(({ startTime, duration }) => ({ startTime, duration })),
    ),
  ).observe({ type: "longtask" });
  const rendered = new WeakSet();
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberUnmount() {},
    onCommitFiberRoot(_id, root) {
      data.commits++;
      function visit(fiber) {
        if (
          fiber.memoizedProps?.className === "markdown" &&
          !rendered.has(fiber.memoizedProps)
        ) {
          rendered.add(fiber.memoizedProps);
          data.markdownRenders++;
        }
        if (fiber.child) visit(fiber.child);
        if (fiber.sibling) visit(fiber.sibling);
      }
      visit(root.current);
    },
  };
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      data.socket = this;
      setTimeout(
        () =>
          data.emit("lan/state", {
            ready: true,
            defaultCwd: threads[0].cwd,
            activeTurns: { stream: "stream-turn", long: "long-turn" },
            questions: [],
          }),
        0,
      );
    }
    send(raw) {
      const request = JSON.parse(raw);
      const { method, params } = request;
      data.requests.push({ method, params, at: performance.now() });
      const id = params.threadId;
      let result = { data: [] };
      if (method === "thread/list")
        result = { data: threads, nextCursor: null };
      if (["thread/read", "thread/resume"].includes(method))
        result = { thread: threads.find((t) => t.id === id) };
      if (method === "config/read") result = { config: {} };
      if (method === "lan/projectless/read") result = { directories: {} };
      if (["thread/items/list", "thread/turns/list"].includes(method)) {
        const turns = histories[id] || [];
        const records =
          method === "thread/items/list"
            ? turns.flatMap((t) =>
                t.items.map((item) => ({ turnId: t.id, item })),
              )
            : turns.map((t) =>
                params.itemsView === "full" ? t : { ...t, items: undefined },
              );
        const offset = Number(params.cursor || 0);
        result = {
          data: records.toReversed().slice(offset, offset + params.limit),
          nextCursor:
            offset + params.limit < records.length
              ? String(offset + params.limit)
              : null,
        };
      }
      const respond = () => {
        if (params.includeStreaming)
          result.streamingMessages = streams[id]
            ? [
                structuredClone(streams[id]),
                ...(data.answers[id]
                  ? [structuredClone(data.answers[id])]
                  : []),
              ]
            : [];
        this.onmessage({ data: JSON.stringify({ id: request.id, result }) });
      };
      if (
        id === "long" &&
        data.holdOlder &&
        method === "thread/turns/list" &&
        params.itemsView === "full"
      )
        data.pending.push(respond);
      else
        setTimeout(
          respond,
          ["thread/items/list", "thread/turns/list"].includes(method) ? 30 : 0,
        );
    }
  };
}
