import test from "node:test";
import assert from "node:assert/strict";
import { bridge } from "../../tests/helpers/bridge.mjs";
import { createStreamingMessages } from "../src/backends/codex/streaming-messages.mjs";

test("活动快照保留 Codex 的思考原文、摘要、计划和命令输出", () => {
  const stream = createStreamingMessages();
  const input = { threadId: "thread", turnId: "turn" };
  const delta = (method, itemId, delta, fields) =>
    stream.event({ method, params: { ...input, itemId, delta, ...fields } });
  const long = "重复文字和 Unicode 🧪\n".repeat(400);
  for (const part of [long, "末尾"]) {
    delta("item/reasoning/textDelta", "reasoning", part, { contentIndex: 0 });
    delta("item/reasoning/summaryTextDelta", "reasoning", part, {
      summaryIndex: 1,
    });
    delta("item/plan/delta", "plan", part);
    delta("item/commandExecution/outputDelta", "shell", part);
  }
  const [reasoning, plan, shell] = stream.read(input.threadId);
  assert.equal(reasoning.content[0], long + "末尾");
  assert.equal(reasoning.summary[1], long + "末尾");
  assert.equal(plan.text, long + "末尾");
  assert.equal(shell.aggregatedOutput, long + "末尾");
});

test("Codex 历史首屏返回同一轮次已收到的未完成正文", async (t) => {
  const app = await bridge(t, (request, socket) => {
    if (request.method !== "thread/items/list") return false;
    assert.equal(Object.hasOwn(request.params, "includeStreaming"), false);
    socket.send(JSON.stringify({ id: request.id, result: { data: [] } }));
    return true;
  });
  const firstClient = await app.connect();
  const threadId = "active-thread";
  const turnId = "current-turn";
  const item = { id: "answer", type: "agentMessage", phase: "final_answer" };
  const delta = (threadId, delta) =>
    app.notify("item/agentMessage/delta", {
      threadId,
      turnId,
      itemId: item.id,
      delta,
    });
  app.notify("turn/started", { threadId, turn: { id: turnId } });
  app.notify("item/started", { threadId, turnId, item: { ...item, text: "" } });
  delta(threadId, "开头");
  const secondClient = await app.connect();
  const read = (params) =>
    app.rpc(secondClient, "thread/items/list", { threadId, ...params });
  delta("other-thread", "另一个对话");
  delta(threadId, "仍在生成");
  assert.deepEqual(await read({ includeStreaming: true }), {
    data: [],
    streamingMessages: [{ ...item, turnId, text: "开头仍在生成" }],
  });
  assert.deepEqual(await read({ includeStreaming: true, cursor: "older" }), {
    data: [],
  });
  assert.deepEqual(await read(), { data: [] });
  app.notify("item/completed", {
    threadId,
    turnId,
    item: { ...item, text: "开头仍在生成，最后完成。" },
  });
  assert.deepEqual(await read({ includeStreaming: true }), {
    data: [],
    streamingMessages: [],
  });
  const user = {
    id: "steering-message",
    type: "userMessage",
    content: [{ type: "text", text: "先检查边界。" }],
  };
  const notifications = [];
  secondClient.on("message", (bytes) => {
    const message = JSON.parse(bytes);
    if (message.method === "item/started") notifications.push(message.params);
  });
  delta(threadId, "补充前被打断的正文");
  app.notify("item/started", { threadId, turnId: "older-turn", item: user });
  assert.deepEqual((await read({ includeStreaming: true })).streamingMessages, [
    { id: item.id, turnId, type: "agentMessage", text: "补充前被打断的正文" },
  ]);
  app.notify("item/started", { threadId, turnId, item: user });
  assert.deepEqual(await read({ includeStreaming: true }), {
    data: [],
    streamingMessages: [],
  });
  assert.deepEqual(notifications.at(-1), {
    threadId,
    turnId,
    item: user,
    discardedStreamingMessageIds: [item.id],
  });
  assert.equal(
    (
      await app.rpc(secondClient, "thread/items/list", {
        threadId: "other-thread",
        includeStreaming: true,
      })
    ).streamingMessages[0].text,
    "另一个对话",
  );
  delta(threadId, "中断前收到的正文");
  app.notify("item/completed", { threadId, turnId, item: user });
  assert.equal(
    (await read({ includeStreaming: true })).streamingMessages[0].text,
    "中断前收到的正文",
  );
  app.notify("turn/completed", {
    threadId,
    turn: { id: turnId, status: "interrupted" },
  });
  assert.deepEqual(await read({ includeStreaming: true }), {
    data: [],
    streamingMessages: [],
  });
  firstClient.close();
});
