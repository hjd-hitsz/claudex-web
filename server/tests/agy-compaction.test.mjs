import { assertHistoryIdle } from "../src/backends/agy/tmp_function/native-history-actions.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyCompactions } from "../src/backends/agy/compactions.mjs";
import {
  agyTokenUsage,
  countAgyCompactions,
} from "../src/backends/agy/context-usage.mjs";
import { readAgyCheckpoint } from "../src/backends/agy/tmp_function/compaction-checkpoint.mjs";
import { createAgyAdapter } from "../src/backends/agy/adapter.mjs";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import {
  acceptDelegation,
  finishDelegation,
} from "../src/backends/delegation/delegation-store.mjs";

function fixture(manual, checkpoint) {
  const activity = {
    input: { compaction: manual },
    session: { id: "thread", tokenUsage: { modelContextWindow: 1048576 } },
    turn: { id: "turn", status: "completed", startedAt: 1, items: [] },
  };
  const events = [];
  const emit = (method, params) => events.push({ method, params });
  const { track } = createAgyCompactions(() => {
    const result = checkpoint();
    return typeof result === "number"
      ? { status: "found", checkpoint: result }
      : result;
  });
  const tracker = track(activity, emit);
  tracker.prepare("native");
  return { tracker, activity, events, emit };
}

test("AG 仅累计已确认的网页压缩记录", () => {
  const turns = [
    {},
    ...["running", "completed", "failed", "interrupted", "unconfirmed"].map(
      (status) => ({ compaction: { status } }),
    ),
  ];
  assert.equal(countAgyCompactions([]), 0);
  assert.equal(countAgyCompactions(turns), 1);
});

test("手动整理保存新会话后完成并清除旧用量", () => {
  const { tracker, activity, events } = fixture(true, () => null);
  assert.equal(
    tracker.update({
      sessionUpdate: "compaction_summary_chunk",
      content: { type: "text", text: "私有整理摘要" },
    }),
    true,
  );
  assert.deepEqual(activity.turn.items, []);
  assert.equal(events[0].params.compaction.status, "running");
  activity.compactionApplied = true;
  assert.equal(tracker.finish().status, "completed");
  assert.equal(activity.turn.items[0].type, "contextCompaction");
  assert.deepEqual(agyTokenUsage(activity), {
    turnId: "turn",
    round: {},
    modelContextWindow: 1048576,
    awaitingMeasurement: true,
  });
  assert(!JSON.stringify(events).includes("私有整理摘要"));
});

test("手动整理失败或未确认时保留原会话上下文占用", () => {
  for (const [turnStatus, expected] of [
    ["failed", "failed"],
    ["interrupted", "interrupted"],
    ["completed", "unconfirmed"],
  ]) {
    const { tracker, activity } = fixture(true, () => 3);
    activity.session.tokenUsage.last = { totalTokens: 71 };
    activity.session.tokenUsage.round = { totalTokens: 71 };
    activity.turn.status = turnStatus;
    assert.equal(tracker.finish().status, expected);
    assert.deepEqual(activity.turn.items, []);
    assert.deepEqual(agyTokenUsage(activity), {
      turnId: "turn",
      round: {},
      last: { totalTokens: 71 },
      modelContextWindow: 1048576,
    });
  }
});

test("自动整理只按新检查点或结构化状态确认，使用原生用量", () => {
  let latest = 4;
  const { tracker, activity } = fixture(false, () => latest);
  assert.equal(tracker.update({ sessionUpdate: "compaction" }), false);
  assert.equal(tracker.finish(), undefined);
  latest = 5;
  activity.usage = { used: 82, size: 1048576 };
  activity.promptUsage = {
    inputTokens: 114,
    cachedReadTokens: 20,
    outputTokens: 16,
    thoughtTokens: 5,
    totalTokens: 155,
  };
  assert.equal(tracker.finish().source, "automatic");
  assert.deepEqual(agyTokenUsage(activity), {
    turnId: "turn",
    round: {
      inputTokens: 114,
      cachedInputTokens: 20,
      outputTokens: 16,
      reasoningOutputTokens: 5,
      totalTokens: 155,
    },
    last: { totalTokens: 82 },
    modelContextWindow: 1048576,
  });
  const structured = fixture(false, () => null);
  const update = (status) =>
    structured.tracker.update({
      sessionUpdate: "compaction_update",
      compactionId: "acp-checkpoint",
      status,
    });
  assert.equal(update("in_progress"), true);
  assert.equal(structured.events[0].params.compaction.status, "running");
  assert.equal(update("failed"), true);
  assert.equal(structured.tracker.finish().status, "failed");
});

test("本轮只记录 ACP 提供的字段，包括显式的零", () => {
  const { activity } = fixture(false, () => null);
  activity.session.tokenUsage.round = { inputTokens: 30, totalTokens: 50 };
  activity.contextChanged = true;
  activity.promptUsage = {
    inputTokens: 0,
    cachedReadTokens: null,
    outputTokens: 8,
    thoughtTokens: -1,
  };
  assert.deepEqual(agyTokenUsage(activity), {
    turnId: "turn",
    round: { inputTokens: 0, outputTokens: 8 },
  });
});

test("按步骤结构读取原生已完成检查点，忽略普通和未完成步骤", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agy-checkpoint-"));
  const id = "7dd340b8-cc05-4a79-a4a1-e43c176b72cf";
  try {
    await mkdir(join(directory, "conversations"));
    const db = new DatabaseSync(join(directory, "conversations", id + ".db"));
    try {
      db.exec(
        "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER); " +
          "INSERT INTO steps VALUES (3, 23, 3), (4, 15, 3), (5, 23, 2);",
      );
    } finally {
      db.close();
    }
    assert.deepEqual(readAgyCheckpoint(id, directory), {
      status: "found",
      checkpoint: 3,
    });
    assert.equal(
      readAgyCheckpoint("../elsewhere", directory).status,
      "notFound",
    );
    const changed = new DatabaseSync(
      join(directory, "conversations", id + ".db"),
    );
    changed.exec("ALTER TABLE steps RENAME COLUMN idx TO sequence");
    changed.close();
    assert.match(readAgyCheckpoint(id, directory).error, /缺少列：idx/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("自动整理跟踪读取失败时保留原因，不增加整理次数", () => {
  let latest = 4;
  const { tracker, activity } = fixture(false, () => latest);
  latest = { status: "busy", error: "SQLITE_BUSY" };
  assert.equal(tracker.finish().status, "unconfirmed");
  assert.equal(activity.turn.compaction.error, "SQLITE_BUSY");
  assert.equal(countAgyCompactions([activity.turn]), 0);
  assert.deepEqual(activity.turn.items, []);
});

test("agy 整理与历史维护等待原生任务和执行同步结束", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agy-native-compact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const session = {
    id: "native",
    turns: [],
    nativeTasks: { task: { status: "running" } },
  };
  assert.throws(
    () =>
      assertHistoryIdle(
        "thread/delete",
        session,
        { tasks: {}, notices: {} },
        {},
      ),
    /原生任务/,
  );
  session.nativeTasks.task.status = "completed";
  session.nativeExecution = { status: "syncing" };
  assert.throws(
    () =>
      assertHistoryIdle(
        "thread/archive",
        session,
        { tasks: {}, notices: {} },
        {},
      ),
    /原生任务/,
  );
  session.nativeExecution.status = "ready";
  assert.doesNotThrow(() =>
    assertHistoryIdle("thread/delete", session, { tasks: {}, notices: {} }, {}),
  );
});

test("手动整理在当前原生会话提交compact命令，不启动摘要agent或创建会话", async () => {
  const { createAgySessionCompaction } =
    await import("../src/backends/agy/tmp_function/session-compact.mjs");
  const calls = [],
    entries = new Map();
  const session = { id: "thread", nativeId: "native-existing" };
  const compact = createAgySessionCompaction({
    compactions: { entries },
    prompt(s, turn, input, blocks) {
      calls.push({ session: s, input, blocks });
      entries.set(s.id, { status: "running" });
      return Promise.resolve(turn);
    },
  });
  const result = compact(session);
  await result.completion;
  assert.equal(result.compaction.status, "running");
  assert.equal(calls[0].session, session);
  assert.deepEqual(calls[0].input, {
    compaction: true,
    nativeCommand: "compact",
  });
  assert.deepEqual(calls[0].blocks, [{ type: "text", text: "/compact" }]);
  assert.equal(session.nativeId, "native-existing");
});
