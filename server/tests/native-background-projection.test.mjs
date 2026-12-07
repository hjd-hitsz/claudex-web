import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAgyBackgroundTasks } from "../src/backends/agy/background-tasks.mjs";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { nativeTaskFacts } from "../src/backends/agy/native-execution.mjs";
import { createBackgroundTasks } from "../src/backends/claude/background-tasks.mjs";

test("AGY 原生与子代理持久投影提供分页日志、终态与真实停止能力", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-background-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const path = join(root, "task.log");
  await writeFile(path, "原生输出\n".repeat(4000));
  const store = createAgyStore(root);
  await store.change((data) => {
    data.sessions.main = {
      id: "main",
      cwd: root,
      turns: [],
      nativeTasks: {
        command: {
          id: "command",
          nativeToolCallId: "provisional",
          kind: "daemon",
          title: "长命令",
          status: "running",
          startedAt: 10,
          logPath: pathToFileURL(path).href,
        },
        child: {
          id: "child",
          nativeSubagentId: "child",
          kind: "subagent",
          title: "代码核对",
          status: "completed",
          completedAt: 15,
          logPath: path,
        },
      },
    };
  });
  let refreshes = 0;
  const methods = createAgyBackgroundTasks({
    store,
    sessions: { native: { refresh: async () => refreshes++ } },
  });
  const list = await methods.get("thread/backgroundTasks/list")({
    threadId: "main",
  });
  assert.equal(list.tasks[0].startedAt, 10000);
  assert.equal(list.tasks[0].canStop, false);
  assert.equal(list.completed[0].owner.id, "child");
  const p = {
    threadId: "main",
    taskId: "command",
    logCursor: true,
    logOffset: 0,
  };
  const first = await methods.get("thread/backgroundTasks/read")(p);
  assert.equal(
    (
      await methods.get("thread/backgroundTasks/read")({
        ...p,
        taskId: "provisional",
      })
    ).id,
    "command",
  );
  assert.equal(first.offset, 0);
  assert.ok(first.nextOffset < first.bytes);
  const second = await methods.get("thread/backgroundTasks/read")({
    ...p,
    logOffset: first.nextOffset,
    logIdentity: first.logIdentity,
    logRevision: first.logRevision,
  });
  assert.equal(second.offset, first.nextOffset);
  await assert.rejects(
    methods.get("thread/backgroundTasks/cancel")(p),
    /无法单独停止/,
  );
  assert.equal(
    (await methods.get("thread/backgroundTasks/list")({ threadId: "main" }))
      .tasks[0].status,
    "running",
  );
  await assert.rejects(
    methods.get("thread/backgroundTasks/read")({ ...p, taskId: "foreign" }),
    /没有此/,
  );
  assert.ok(refreshes >= 5);
  const persisted = (await createAgyStore(root).read()).sessions.main;
  assert.equal(persisted.nativeTasks.child.status, "completed");
  assert.equal(
    (await nativeTaskFacts(persisted, { steps: [] })).child.status,
    "completed",
  );
});

test("Claude 子代理、终端共用状态视图，晚到 level/start 与旧 run 不覆盖终态", async () => {
  let session = { cwd: "/tmp", backgroundTasks: {} };
  const tasks = createBackgroundTasks({
    storage: {
      read: async () => ({ sessions: { main: session } }),
      update: async (change) => {
        session = (await change({ sessions: { main: session } })).sessions.main;
      },
    },
    save: async (_, update) => {
      session = update(session);
    },
    emit() {},
  });
  const owner = {
    lastTurnId: "turn",
    query: {
      stopTask: async () => {},
      getTaskOutput: async () => ({ output: "原生子代理输出" }),
    },
  };
  const event = (message) =>
    tasks.event("main", { type: "system", ...message }, owner);
  const child = {
    task_id: "child",
    run_id: "002",
    task_type: "local_agent",
    description: "子代理",
    is_backgrounded: true,
  };
  await event({ ...child, subtype: "task_started" });
  await event({
    task_id: "child",
    run_id: "002",
    subtype: "task_notification",
    status: "completed",
    summary: "结果",
  });
  await event({ subtype: "background_tasks_changed", tasks: [child] });
  await event({ ...child, subtype: "task_started" });
  await event({
    ...child,
    run_id: "001",
    subtype: "task_notification",
    status: "failed",
  });
  let result = await tasks.handlers.get("thread/backgroundTasks/list")({
    threadId: "main",
  });
  assert.equal(result.tasks.length, 0);
  assert.equal(result.completed[0].kind, "subagent");
  assert.equal(result.completed[0].status, "completed");
  assert.equal(result.completed[0].canStop, false);
  assert.equal(
    (
      await tasks.handlers.get("thread/backgroundTasks/read")({
        threadId: "main",
        taskId: "child",
      })
    ).output,
    "原生子代理输出",
  );
  await event({ ...child, run_id: "003", subtype: "task_started" });
  result = await tasks.handlers.get("thread/backgroundTasks/list")({
    threadId: "main",
  });
  assert.equal(result.tasks[0].status, "running");
  assert.equal(result.tasks[0].canStop, true);
  assert.equal(result.tasks[0].completedAt, undefined);
});

test("AGY 原生任务 ID 到达后合并同一工具调用的全部临时记录，并保持确认终态", async () => {
  const session = {
    id: "main",
    nativeId: "native",
    turns: [],
    nativeTasks: {
      call: { id: "call", nativeToolCallId: "call", status: "unknown" },
      job: {
        id: "job",
        nativeTaskId: "job",
        nativeToolCallId: "call",
        status: "completed",
        completedAt: 15,
      },
    },
  };
  const result = await nativeTaskFacts(session, {
    steps: [
      {
        callId: "call",
        taskId: "job",
        tool: "run_command",
        status: 1,
        arguments: {},
        startedAt: 10,
      },
    ],
  });
  assert.deepEqual(Object.keys(result), ["job"]);
  assert.equal(result.job.status, "completed");
  assert.equal(result.job.completedAt, 15);
});
