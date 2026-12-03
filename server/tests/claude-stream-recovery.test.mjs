import assert from "node:assert/strict";
import test from "node:test";
import { createExecutionStream } from "../src/backends/claude/execution-stream.mjs";
import { createClaudeSessions } from "../src/backends/claude/sessions.mjs";
import { createCompactions } from "../src/compaction.mjs";

test("Claude 活动历史按会话恢复已完成条目和 SDK 未完成增量", async () => {
  const threadId = "running";
  const turnId = "turn";
  const turn = {
    id: turnId,
    status: "inProgress",
    mode: "plan",
    items: [{ id: "input", type: "userMessage" }],
  };
  const active = { turn };
  const index = {
    sessions: { [threadId]: { id: threadId }, idle: { id: "idle" } },
  };
  const events = [];
  const { accept } = createExecutionStream({
    threadId,
    emit: (method, params) => events.push({ method, params }),
    save: () => assert.fail("未完成增量由当前执行轮次持有"),
  });
  await accept({ type: "message_start", message: { id: "native" } }, active);
  const delta = (index, delta) =>
    accept({ type: "content_block_delta", index, delta }, active);
  await delta(0, { type: "thinking_delta", thinking: "分析" });
  await delta(1, { type: "text_delta", text: "先核对" });
  await delta(1, { type: "text_delta", text: "原生历史" });

  const sessions = createClaudeSessions({
    storage: { read: async () => index },
    runtime: { running: new Map([[threadId, active]]) },
    compactions: createCompactions(() => {}),
  });
  const page = (id, cursor) =>
    sessions.request("thread/items/list", {
      threadId: id,
      cursor,
      includeStreaming: true,
    });
  const first = await page(threadId);
  assert.deepEqual(first.data, [{ turnId, item: turn.items[0] }]);
  assert.deepEqual(first.streamingMessages, [
    {
      id: "native-0",
      type: "reasoning",
      turnId,
      summary: [{ title: "思考", text: "分析" }],
    },
    { id: "native-1", type: "plan", turnId, text: "先核对原生历史" },
  ]);
  assert.deepEqual((await page("idle")).streamingMessages, []);
  assert.equal((await page(threadId, "1")).streamingMessages, undefined);
  assert.equal(events.at(-1).params.itemId, "native-1");
  await delta(1, { type: "text_delta", text: "再继续" });
  assert.equal(first.streamingMessages[1].text, "先核对原生历史");
  assert.equal(
    (await page(threadId)).streamingMessages[1].text,
    "先核对原生历史再继续",
  );
});
