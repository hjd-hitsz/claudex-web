import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createExecutorRequests } from "../src/backends/delegation/executor-requests.mjs";
function fixture() {
  const sent = [];
  const entry = {
    runtimeId: "fixture",
    connectionKey: "first",
    client: { readyState: 1 },
    replies: new Map(),
    adapter: {
      ready: true,
      receive(client, message) {
        sent.push({ client, message });
      },
    },
  };
  const reply = (index, value) =>
    entry.replies.get(sent[index].message.id)?.({ result: value });
  return { entry, sent, reply };
}
test("并发历史读取合并，30 秒等待策略缩时验证保留迟到成功且向适配器取消预处理", async () => {
  const call = createExecutorRequests({ timeoutMs: 15, retentionMs: 100 });
  const f = fixture();
  const a = call(f.entry, "thread/read", { threadId: "child" });
  const b = call(f.entry, "thread/read", { threadId: "child" });
  assert.equal(a, b);
  await assert.rejects(a, { code: "ETIMEDOUT" });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].client.signal.aborted, true);
  f.reply(0, { revision: 1 });
  assert.deepEqual(await call(f.entry, "thread/read", { threadId: "child" }), {
    revision: 1,
  });
  assert.equal(f.entry.replies.size, 0);
});
test("超时后一次重试成功，旧读取迟到不覆盖新修订，重连使用独立请求", async () => {
  const call = createExecutorRequests({ timeoutMs: 15, retentionMs: 100 });
  const f = fixture();
  await assert.rejects(
    call(f.entry, "thread/items/list", { threadId: "child" }),
    /超时/,
  );
  const retry = call(f.entry, "thread/items/list", { threadId: "child" });
  await delay(0);
  f.reply(1, { revision: 2 });
  assert.deepEqual(await retry, { revision: 2 });
  f.reply(0, { revision: 1 });
  const next = call(f.entry, "thread/items/list", { threadId: "child" });
  await delay(0);
  assert.equal(f.sent.length, 3);
  f.reply(2, { revision: 3 });
  await next;
  f.entry.connectionKey = "second";
  const reconnected = call(f.entry, "thread/items/list", { threadId: "child" });
  await delay(0);
  assert.equal(f.sent.length, 4);
  f.reply(3, { revision: 4 });
  await reconnected;
});
test("失败读取可重试且没有持久负缓存", async () => {
  const call = createExecutorRequests({ timeoutMs: 100 });
  const f = fixture();
  const failed = call(f.entry, "thread/read", { threadId: "child" });
  await delay(0);
  f.entry.replies.get(f.sent[0].message.id)({
    error: { message: "disconnected", code: -32000 },
  });
  await assert.rejects(failed, /disconnected/);
  const retry = call(f.entry, "thread/read", { threadId: "child" });
  await delay(0);
  f.reply(1, { ok: true });
  assert.deepEqual(await retry, { ok: true });
});
