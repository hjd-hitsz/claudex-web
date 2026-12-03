import assert from "node:assert/strict";
import React, { act } from "react";
import { create } from "react-test-renderer";

export async function testStreamingSwitch(app, setResponse, emit) {
  const original = app.get();
  const thread = { id: "streaming-switch", cwd: "/fixture/stream" };
  const body = "完整的思考 **正文**。\n\n".repeat(1800);
  const pending = Promise.withResolvers();
  let view;
  let opening;
  setResponse(({ method, params }) => {
    if (["thread/read", "thread/resume"].includes(method)) return { thread };
    if (method === "thread/items/list")
      return {
        data: [
          {
            turnId: "live",
            item: {
              id: "input",
              type: "userMessage",
              content: [{ type: "text", text: "继续输出" }],
            },
          },
        ],
        streamingMessages: [
          {
            id: "thought",
            turnId: "live",
            type: "reasoning",
            summary: [{ title: "思考", text: body }],
          },
        ],
        nextCursor: "older",
      };
    if (method === "thread/turns/list" && params.itemsView === "full")
      return pending.promise;
    return { data: [] };
  });
  const details = () =>
    view.root.findByProps({ className: "activity reasoning-summary" });
  const markdown = () => details().findAllByProps({ className: "markdown" });
  try {
    app.newChat(thread.cwd);
    app.set({
      connected: true,
      active: { [thread.id]: "live" },
      plans: {},
      questions: [],
    });
    await act(async () => {
      opening = app.openThread(thread.id);
      view = create(React.createElement(app.Conversation));
    });
    assert.equal(app.get().loading, false);
    assert.equal(
      app.get().items.find((i) => i.id === "thought").summary[0].text,
      body,
    );
    assert.equal(markdown().length, 0, "首屏折叠思考不解析 Markdown");
    await act(async () => {
      await emit("item/reasoning/summaryTextDelta", {
        threadId: thread.id,
        turnId: "live",
        itemId: "thought",
        summaryIndex: 0,
        delta: "切换期间增量。",
      });
    });
    assert.equal(markdown().length, 0, "折叠期间增量保留在状态中");
    await act(async () =>
      details().props.onToggle({ currentTarget: { open: true } }),
    );
    assert.equal(markdown().length, 1);
    assert(JSON.stringify(view.toJSON()).includes("切换期间增量。"));
    await act(async () => {
      await emit("item/reasoning/summaryTextDelta", {
        threadId: thread.id,
        turnId: "live",
        itemId: "thought",
        summaryIndex: 0,
        delta: "展开期间增量。",
      });
    });
    assert(JSON.stringify(view.toJSON()).includes("展开期间增量。"));
    await act(async () => {
      pending.resolve({
        data: [
          {
            id: "old",
            items: [
              { id: "old-answer", type: "agentMessage", text: "较早回答" },
            ],
          },
        ],
        nextCursor: null,
      });
      await opening;
    });
    assert.equal(
      app.get().items.find((i) => i.id === "thought").summary[0].text,
      body + "切换期间增量。展开期间增量。",
    );
    assert(JSON.stringify(view.toJSON()).includes("展开期间增量。"));
    await act(async () =>
      details().props.onToggle({ currentTarget: { open: false } }),
    );
    assert.equal(markdown().length, 0, "重新折叠卸载正文，后续增量保持轻量");
    await act(async () =>
      details().props.onToggle({ currentTarget: { open: true } }),
    );
    assert(JSON.stringify(view.toJSON()).includes("展开期间增量。"));
  } finally {
    pending.resolve({ data: [], nextCursor: null });
    await opening;
    if (view) await act(async () => view.unmount());
    app.newChat();
    app.set(original);
  }
  console.log(
    "PASS 切换到流式会话首屏不解析折叠正文，历史分页保留增量，展开及重开显示全文",
  );
}
