import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isThreadRunning } from "../../client/src/domain/thread-order.js";
import { createCodexConversationManager } from "../src/backends/codex/conversation-manager.mjs";
import { codexConversationMcpName } from "../src/backends/codex/conversation-tools.mjs";
import { runtimeIdentity } from "../src/conversation-manager/address.mjs";
import { createConversationManager } from "../src/conversation-manager/manager.mjs";
import { formatConversationMessage } from "../src/conversation-manager/message.mjs";
import { openConversationStore } from "../../tests/helpers/legacy-conversation-store.mjs";

const backend = { id: "codex", type: "codex", dataDir: "/fixture/codex" };
const thread = (number, title) => ({
  threadId: `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
  runtimeId: runtimeIdentity(backend),
  title,
  cwd: "/fixture/project",
});
const sender = thread(1, "交接发起方");
const archive = thread(2, "归档收件方");
const receiver = thread(3, "交接收件方");
const waiting = thread(4, "仍在等待回复");
const terminal = thread(5, "运行中的后台终端");
const linked = thread(6, "等待关联回复");
const threads = [sender, archive, receiver, waiting, terminal, linked];

async function eventually(check) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(10);
  }
  assert.fail("投递状态未在测试期限内到达");
}

async function fixture(t, { archived = true, readArchive, seed }) {
  const configDir = await mkdtemp(join(tmpdir(), "claudex-settlement-"));
  const archiveRead = Promise.withResolvers();
  const messages = new Map();
  const store = await openConversationStore(
    join(configDir, "conversation-manager"),
  );
  function insert(from, to, { body, status, receipt, expectReply = true }) {
    const message = store.insert(body, null, from, to, body, expectReply);
    store.update(message.id, status, receipt);
    return message;
  }
  const records = seed(insert);
  store.close();
  let manager;
  t.after(async () => {
    archiveRead.resolve();
    await manager?.close();
    await rm(configDir, { recursive: true, force: true });
  });
  const archiveCalls = [];
  const adapter = createCodexConversationManager({
    transport: {
      ready: true,
      async call(method, { threadId, cursor, toolOutput }) {
        const target = threads.find((entry) => entry.threadId === threadId);
        assert(target);
        if (method === "thread/read")
          return {
            thread: {
              id: threadId,
              name: target.title,
              cwd: target.cwd,
              status: { type: "notLoaded" },
              ...(target === archive &&
                archived && { path: "/fixture/codex/archived_sessions/test" }),
            },
          };
        if (method === "thread/turns/list") {
          if (target === archive) {
            archiveCalls.push(cursor);
            return readArchive(cursor, records, archiveRead.promise);
          }
          return { data: messages.get(threadId) ?? [], nextCursor: null };
        }
        assert.equal(method, "turn/start");
        const turn = {
          id: "reply-turn",
          status: "completed",
          itemsView: "full",
          items: [
            { ...toolOutput, id: "reply-item", type: "functionCallOutput" },
          ],
        };
        messages.set(threadId, [turn]);
        return { turn };
      },
    },
    subscriptions: {
      retainThread: () => () => {},
      releasing: new Map(),
      resumeForWrite: async () => {},
    },
    busy: () => false,
    backgroundActivity: async () => ({
      loaded: new Set(threads.map(({ threadId }) => threadId)),
      running: new Set([terminal.threadId]),
      complete: true,
    }),
  });
  async function start() {
    manager = createConversationManager({ configDir, retryMs: 5 });
    await manager.start();
    const { callConversationTool } = manager.bindBackend(
      backend,
      () => adapter,
    );
    return (actor, args) => callConversationTool(actor, "thread_chat", args);
  }
  let chat = await start();
  return {
    records,
    archiveCalls,
    proceed: archiveRead.resolve,
    chat: (...args) => chat(...args),
    async restart() {
      await manager.close();
      chat = await start();
    },
    async activity({ threadId }) {
      const snapshot = await manager.listActivity();
      assert.equal(snapshot.complete, true);
      const fact = snapshot.activities.find(
        (entry) => entry.threadId === threadId,
      );
      return {
        live: fact?.live ?? false,
        spinner: isThreadRunning(
          { id: threadId },
          { active: {}, conversationActivity: { [threadId]: fact } },
        ),
        activities: fact?.activities ?? [],
      };
    },
    status: (actor, { id }) => chat(actor, { action: "status", messageId: id }),
  };
}

const active = (...activities) => ({ live: true, spinner: true, activities });
const idle = { live: false, spinner: false, activities: [] };

test("旧账本核对失败保留跟踪，显式结案与关联回复及独立活动正常", async (t) => {
  const app = await fixture(t, {
    seed: (insert) => ({
      lost: insert(sender, archive, {
        body: "模拟第 48 条",
        status: "unknown",
        receipt: { reason: "恢复对话超时" },
      }),
      handoff: insert(sender, receiver, {
        body: "模拟第 74 条",
        status: "delivered",
      }),
      question: insert(waiting, receiver, {
        body: "仍需答复的请求",
        status: "delivered",
      }),
      linked: insert(linked, receiver, {
        body: "需要关联回复的交接",
        status: "delivered",
      }),
    }),
    async readArchive(_cursor, _records, proceed) {
      await proceed;
      throw new Error("归档原生历史无法访问");
    },
  });
  const { lost, handoff } = app.records;
  const initial = await app.activity(sender);
  assert.deepEqual(initial, active("collaborating", "waitingForPeer"));
  assert.deepEqual(await app.activity(linked), active("waitingForPeer"));
  t.diagnostic(JSON.stringify({ phase: "结算前", ...initial }));
  app.proceed();
  const result = await eventually(async () => {
    const value = await app.status(sender, lost);
    return value.receipt.reason === "归档原生历史无法访问" && value;
  });
  assert(app.archiveCalls.length >= 1);
  assert.equal(result.dimensions.delivery.phase, "reconcile_pending");
  await app.chat(sender, { action: "stop_tracking", messageId: lost.id });
  assert.equal(result.receipt.reason, "归档原生历史无法访问");
  const second = await app.activity(sender);
  assert.deepEqual(second, active("waitingForPeer"));
  t.diagnostic(
    JSON.stringify({ phase: "投递跟踪结算", status: result.status, ...second }),
  );
  assert.deepEqual(
    await app.chat(sender, {
      action: "stop_waiting",
      messageId: handoff.id,
    }),
    { messageId: handoff.id, waitingForReply: false },
  );
  const settled = await app.activity(sender);
  assert.deepEqual(settled, idle);
  t.diagnostic(JSON.stringify({ phase: "两条记录均已结算", ...settled }));

  const reply = await app.chat(receiver, {
    action: "reply",
    replyTo: app.records.linked.id,
    body: "确认交接完成",
    requestId: "confirm-handoff",
  });
  const delivery = await eventually(async () => {
    const value = await app.status(linked, app.records.linked);
    return value.replies[0]?.status === "delivered" && value.replies[0];
  });
  assert.equal(delivery.messageId, reply.messageId);
  assert.equal(delivery.replyTo, app.records.linked.id);
  assert.deepEqual(await app.activity(linked), idle);
  const pending = await app.activity(waiting);
  const background = await app.activity(terminal);
  assert.deepEqual(pending, active("waitingForPeer"));
  assert.deepEqual(background, active("background"));
  t.diagnostic(JSON.stringify({ phase: "正常状态对照", pending, background }));
});

test("归档后重读完整分页，按原生回执确认送达并为缺失输入保留等待", async (t) => {
  const app = await fixture(t, {
    seed: (insert) => ({
      found: insert(sender, archive, {
        body: "此前投递已送达",
        status: "unknown",
        receipt: { historyCursor: null, unresolvedChecks: 7 },
      }),
      absent: insert(waiting, archive, {
        body: "无精确投递回执",
        status: "unknown",
        receipt: { historyCursor: null },
      }),
    }),
    async readArchive(cursor, { found }, proceed) {
      await proceed;
      if (cursor !== "last")
        return { data: [], nextCursor: cursor ? "last" : "older" };
      return {
        data: [
          {
            id: "historical-turn",
            itemsView: "full",
            items: [
              {
                id: "exact-item",
                type: "functionCallOutput",
                name: "thread_chat_message",
                namespace: codexConversationMcpName,
                output: formatConversationMessage(
                  found,
                  codexConversationMcpName,
                ),
              },
            ],
          },
        ],
        nextCursor: null,
      };
    },
  });
  assert.deepEqual(
    await app.activity(sender),
    active("collaborating", "waitingForPeer"),
  );
  assert.deepEqual(
    await app.activity(waiting),
    active("collaborating", "waitingForPeer"),
  );
  app.proceed();
  const { found, absent } = app.records;
  const missing = await eventually(async () => {
    const value = await app.status(waiting, absent);
    return value.dimensions.delivery.phase === "waiting" && value;
  });
  assert.match(missing.receipt.reason, /等待归档会话恢复可写/);
  const delivered = await app.status(sender, found);
  assert.equal(delivered.status, "delivered");
  assert.deepEqual(delivered.receipt.evidence, {
    turnId: "historical-turn",
    itemId: "exact-item",
  });
  assert.deepEqual(await app.activity(sender), active("waitingForPeer"));
  const settled = await app.activity(waiting);
  assert.deepEqual(settled, active("collaborating", "waitingForPeer"));
  t.diagnostic(
    JSON.stringify({
      phase: "归档核对结束",
      status: missing.status,
      ...settled,
    }),
  );
});

test("发送方显式结束投递跟踪，迟到的核对结果与重启均保留终态", async (t) => {
  const app = await fixture(t, {
    seed: (insert) => ({
      lost: insert(sender, archive, {
        body: "已提交且回执不确定",
        status: "queued",
        receipt: { evidence: { turnId: "admitted" }, reason: "断线" },
      }),
    }),
    async readArchive(_cursor, _records, proceed) {
      await proceed;
      return { data: [], nextCursor: null };
    },
  });
  await eventually(() => app.archiveCalls.length);
  const { lost } = app.records;
  const stop = { action: "stop_tracking", messageId: lost.id };
  await assert.rejects(app.chat(archive, stop), /只有发送方/);
  assert.deepEqual(
    await app.activity(sender),
    active("collaborating", "waitingForPeer"),
  );
  const response = { messageId: lost.id, status: "unconfirmed" };
  assert.deepEqual(await app.chat(sender, stop), response);
  assert.deepEqual(await app.chat(sender, stop), response);
  app.proceed();
  await app.restart();
  const settlement = await app.status(sender, lost);
  assert.equal(settlement.status, "unconfirmed");
  assert.deepEqual(settlement.receipt, {
    evidence: { turnId: "admitted" },
    reason: "断线",
    trackingEnded: "sender",
  });
  const snapshot = await app.activity(sender);
  assert.deepEqual(snapshot, idle);
  assert.deepEqual(app.archiveCalls, [undefined]);
  t.diagnostic(JSON.stringify({ phase: "显式结束投递跟踪", ...snapshot }));
});
