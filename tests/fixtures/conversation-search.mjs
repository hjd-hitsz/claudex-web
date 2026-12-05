export const conversationSearchThreads = [
  {
    id: "planner",
    threadId: "planner",
    backendId: "codex",
    title: "RRT 碰撞检测",
    cwd: "/demo/marsupial",
  },
  {
    id: "notes",
    threadId: "notes",
    backendId: "codex",
    name: "marsupial 工作日志",
    cwd: "/demo/notes",
  },
  {
    id: "short",
    threadId: "short",
    backendId: "codex",
    name: "当前会话",
    cwd: "/demo/marsupial",
  },
  {
    id: "training",
    threadId: "training",
    backendId: "codex",
    name: "训练吞吐优化",
    cwd: "/demo/gemma3_loop",
  },
  {
    id: "archived",
    threadId: "archived",
    backendId: "codex",
    title: "归档的规划会话",
    cwd: "/demo/marsupial",
    archived: true,
  },
  {
    id: "backend:claude:shape",
    threadId: "backend:claude:shape",
    backendId: "claude",
    name: "车体形状与局部规划",
    cwd: "/demo/marsupial",
  },
];

// 会话目录经过本地 HTTP 服务中的生产目录聚合器；文件和技能沿用提及夹具。
export function conversationSearchFixture() {
  const send = WebSocket.prototype.send;
  window.historySearch = { requests: [], pending: [], hold: null };
  WebSocket.prototype.send = function (raw) {
    const request = JSON.parse(raw);
    if (request.method !== "lan/conversations/directory")
      return send.call(this, raw);
    window.historySearch.requests.push(request);
    fetch("/catalog?query=" + encodeURIComponent(request.params.query || ""))
      .then((response) => response.json())
      .then((result) => {
        const respond = () =>
          this.onmessage({ data: JSON.stringify({ id: request.id, result }) });
        if (window.historySearch.hold === request.params.query)
          window.historySearch.pending.push(respond);
        else respond();
      });
  };
}
