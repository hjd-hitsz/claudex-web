export function subagentLayoutFixture({ delegated = true } = {}) {
  localStorage.clear();
  localStorage.setItem("cx-current", "layout-parent");
  localStorage.setItem("cx-theme", JSON.stringify("light"));
  const childId = delegated ? "delegation/layout-task" : "layout-child";
  const parent = {
    id: "layout-parent",
    name: "子代理详情视觉验收",
    cwd: "/fixture/project",
    createdAt: 1,
  };
  const child = {
    id: childId,
    cwd: parent.cwd,
    model: "fixture-model",
    reasoningEffort: "high",
    context: { usedTokens: 10671, totalTokens: 200000, compactCount: 3 },
  };
  const activity = {
    id: "layout-spawn",
    type: "subAgentActivity",
    kind: "completed",
    agentThreadId: childId,
    agentPath: "/root/历史读取复核",
    ...(delegated && {
      delegation: {
        taskId: "layout-task",
        target: "claude",
        executorThreadId: "layout-executor",
        taskSummary: "核对历史读取与界面状态",
      },
    }),
  };
  const turns = Array.from({ length: 100 }, (_, i) => ({
    id: "child-turn-" + i,
    status: "completed",
  }));
  const records = turns.flatMap((turn, i) =>
    [
      {
        id: "question-" + i,
        type: "userMessage",
        content: [{ type: "text", text: "请核对第 " + (i + 1) + " 轮读取。" }],
      },
      {
        id: "reply-" + i,
        type: "agentMessage",
        phase: "final_answer",
        text:
          "### 第 " +
          (i + 1) +
          " 轮核对\n\n" +
          "首批正文已经就绪，后补信息独立显示。关闭详情后再次打开，可以继续阅读已有的历史。".repeat(
            8,
          ) +
          "\n\n状态、模型、思考强度和上下文应完整显示。错误提示保留重试入口，正文仍可滚动阅读。".repeat(
            5,
          ) +
          "\n\n- 核对请求与响应的顺序。\n- 保留成功读取的内容。\n\n" +
          "本轮记录核对完成，末次追加已经显示。",
      },
    ].map((item) => ({ turnId: turn.id, item })),
  );
  window.layoutFixture = { childId, child, failTurns: false, requests: [] };
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      window.layoutFixture.socket = this;
      setTimeout(
        () =>
          this.onmessage?.({
            data: JSON.stringify({
              method: "lan/state",
              params: {
                ready: true,
                defaultCwd: parent.cwd,
                activeTurns: {},
                questions: [],
              },
            }),
          }),
        0,
      );
    }
    send(raw) {
      const m = JSON.parse(raw),
        p = m.params || {},
        isChild = p.threadId === childId;
      window.layoutFixture.requests.push(m);
      let result = {},
        error;
      if (m.method === "thread/list")
        result = { data: [parent], nextCursor: null };
      if (["thread/read", "thread/resume"].includes(m.method))
        result = { thread: isChild ? child : parent };
      if (m.method === "thread/turns/list") {
        if (isChild && window.layoutFixture.failTurns)
          error = {
            code: -32000,
            message: "请求等待超时，请核对操作结果后重试。",
          };
        else
          result = {
            data: isChild
              ? turns.toReversed()
              : [{ id: "parent-turn", status: "completed", items: [] }],
            nextCursor: null,
          };
      }
      if (m.method === "thread/items/list") {
        const all = isChild
          ? records.toReversed()
          : [
              {
                turnId: "parent-turn",
                item: {
                  id: "parent-input",
                  type: "userMessage",
                  content: [
                    {
                      type: "text",
                      text: "核对隔离历史的正文、状态与错误提示。",
                    },
                  ],
                },
              },
              { turnId: "parent-turn", item: activity },
            ];
        const offset = Number(p.cursor || 0),
          limit = p.limit || 100;
        result = {
          data: all.slice(offset, offset + limit),
          nextCursor:
            offset + limit < all.length ? String(offset + limit) : null,
        };
      }
      if (["model/list", "skills/list"].includes(m.method))
        result = { data: [] };
      if (m.method === "lan/agents/messages") result = { messages: [] };
      if (m.method === "thread/backgroundTasks/list") result = { tasks: [] };
      if (m.method === "config/read") result = { config: {} };
      if (m.method === "lan/projectless/read") result = { directories: {} };
      setTimeout(
        () =>
          this.onmessage?.({
            data: JSON.stringify({
              id: m.id,
              ...(error ? { error } : { result }),
            }),
          }),
        8,
      );
    }
  };
}
