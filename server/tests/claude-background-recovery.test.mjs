import test from "node:test";
import assert from "node:assert/strict";
import { createBackgroundTasks } from "../src/backends/claude/background-tasks.mjs";
import { recoverClaudeSessions } from "../src/backends/claude/recovery.mjs";
import { captureNativeProcesses } from "../src/backends/claude/process-ownership.mjs";

function fixture(backgroundTasks, extra = {}) {
  let data = {
    sessions: { thread: { cwd: "/tmp", backgroundTasks, ...extra } },
  };
  const events = [];
  const storage = {
    read: async () => data,
    update: async (change) => (data = await change(data)),
  };
  const options = {
    storage,
    save: (id, change) =>
      storage.update((previous) => ({
        ...previous,
        sessions: {
          ...previous.sessions,
          [id]: change(previous.sessions[id]),
        },
      })),
    emit: (method, params) => events.push({ method, params }),
  };
  const controller = () => createBackgroundTasks(options);
  return { storage, controller, events };
}
const task = (task_id, extra = {}) => ({
  task_id,
  task_type: "local_bash",
  is_backgrounded: true,
  status: "running",
  ...extra,
});
const invoke = (controller, operation, params = {}) =>
  controller.handlers.get(`thread/backgroundTasks/${operation}`)({
    threadId: "thread",
    ...params,
  });

test("owners 存在时单项停止仅交给所属 SDK，失败保留状态且不降级清理进程", async (t) => {
  const signals = [];
  t.mock.method(process, "kill", (...args) => signals.push(args));
  const f = fixture({});
  const tasks = f.controller();
  const stopped = [];
  let fail = false;
  const owner = {
    query: {
      stopTask: async (id) => {
        stopped.push(id);
        if (fail) throw new Error("native stop failed");
      },
    },
  };
  await tasks.event(
    "thread",
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [task("first"), task("second")],
    },
    owner,
  );
  await invoke(tasks, "cancel", { taskId: "first" });
  assert.deepEqual(stopped, ["first"]);
  let saved = (await f.storage.read()).sessions.thread.backgroundTasks;
  assert.equal(saved.first.status, "stopped");
  assert.equal(saved.second.status, "running");
  fail = true;
  await assert.rejects(
    invoke(tasks, "cancel", { taskId: "second" }),
    /native stop failed/,
  );
  saved = (await f.storage.read()).sessions.thread.backgroundTasks;
  assert.equal(saved.second.status, "running");
  assert.deepEqual(signals, []);
});

test("恢复剥离旧任务上的会话树身份，单项与全部停止均如实拒绝未知控制", async (t) => {
  const { owner } = await captureNativeProcesses(process.pid);
  const signals = [];
  t.mock.method(process, "kill", (...args) => signals.push(args));
  const f = fixture(
    {
      first: task("first", { nativeProcess: owner, nativeChildren: [owner] }),
      second: task("second"),
      done: task("done", { status: "completed" }),
    },
    { nativeProcess: owner, nativeChildren: [owner] },
  );
  await recoverClaudeSessions(f.storage);
  const recovered = (await f.storage.read()).sessions.thread;
  assert.deepEqual(recovered.nativeProcess, owner);
  for (const id of ["first", "second"]) {
    assert.equal(recovered.backgroundTasks[id].status, "unknown");
    assert.equal(recovered.backgroundTasks[id].nativeProcess, undefined);
    assert.equal(recovered.backgroundTasks[id].nativeChildren, undefined);
  }
  assert.equal(recovered.backgroundTasks.done.status, "completed");
  const tasks = f.controller();
  await assert.rejects(
    invoke(tasks, "cancel", { taskId: "first" }),
    /状态未知.*无法单独停止/,
  );
  assert.deepEqual(
    (await invoke(tasks, "list")).tasks.map((entry) => entry.status),
    ["unknown", "unknown"],
  );
  assert.equal(
    (await invoke(tasks, "read", { taskId: "first" }).catch((e) => e)).message,
    "原生后台终端输出当前不可读取",
  );
  await assert.rejects(
    tasks.handlers.get("thread/backgroundTerminals/clean")({
      threadId: "thread",
    }),
    /无法单独停止/,
  );
  assert.deepEqual(signals, []);
});

test("owners 丢失但尚未恢复时拒绝旧会话身份，缺失或过期 PID 均保持 unknown", async (t) => {
  const { owner } = await captureNativeProcesses(process.pid);
  const signals = [];
  t.mock.method(process, "kill", (...args) => signals.push(args));
  for (const nativeProcess of [
    undefined,
    owner,
    { ...owner, startTime: "expired", bootId: "previous-boot", pgid: -1 },
  ]) {
    const f = fixture({ first: task("first", { nativeProcess }) });
    await assert.rejects(
      invoke(f.controller(), "cancel", { taskId: "first" }),
      /无法单独停止/,
    );
    assert.equal(
      (await f.storage.read()).sessions.thread.backgroundTasks.first.status,
      "unknown",
    );
  }
  assert.deepEqual(signals, []);
});

test("重连后的新 CLI 空快照将所属活跃任务标为待核对，保留其他进程的任务", async () => {
  const f = fixture({ old: task("old", { status: "unknown" }) });
  const tasks = f.controller();
  const owner = { query: {} };
  const snapshot = (entries) =>
    tasks.event(
      "thread",
      { type: "system", subtype: "background_tasks_changed", tasks: entries },
      owner,
    );
  await snapshot([task("new")]);
  await snapshot([]);
  const saved = (await f.storage.read()).sessions.thread.backgroundTasks;
  assert.equal(saved.old.status, "unknown");
  assert.equal(saved.new.status, "unknown");
  assert.equal(saved.new.reason, "awaiting_native_terminal");
});

test("死亡进程在恢复及后续核对中结算中断，终态释放、存活保留、无身份 unknown 可读且不占用", async (t) => {
  const { owner } = await captureNativeProcesses(process.pid);
  const dead = { ...owner, pid: 2147483647 };
  const signals = [];
  t.mock.method(process, "kill", (...args) => signals.push(args));
  const { reconcileBackgroundTasks } =
    await import("../src/backends/claude/background-task-reconciliation.mjs");
  for (const recover of [true, false]) {
    const f = fixture(
      { first: task("first"), done: task("done", { status: "completed" }) },
      { nativeProcess: dead },
    );
    if (recover) await recoverClaudeSessions(f.storage);
    const occupied = await reconcileBackgroundTasks(f.storage);
    assert.deepEqual(occupied, {});
    const saved = (await f.storage.read()).sessions.thread.backgroundTasks;
    assert.equal(saved.first.status, "interrupted");
    assert.equal(saved.first.reason, "native_process_exit");
    assert.ok(saved.first.completedAt > 0);
    assert.equal(saved.done.status, "completed");
    const listed = await invoke(f.controller(), "list");
    assert.equal(listed.tasks.length, 0);
    assert.equal(listed.completed.length, 2);
    await invoke(f.controller(), "cancel", { taskId: "first" });
  }
  const live = fixture(
    { first: task("first", { status: "unknown" }) },
    { nativeProcess: owner },
  );
  assert.equal((await live.controller().occupancy()).thread.length, 1);
  await live.storage.update((data) => ({
    ...data,
    sessions: { thread: { ...data.sessions.thread, nativeProcess: dead } },
  }));
  assert.deepEqual(await live.controller().occupancy(), {});
  assert.equal(
    (await live.storage.read()).sessions.thread.backgroundTasks.first.status,
    "interrupted",
  );
  const missing = fixture({ first: task("first") });
  assert.deepEqual(await missing.controller().occupancy(), {});
  assert.equal(
    (await invoke(missing.controller(), "list")).tasks[0].status,
    "unknown",
  );
  assert.deepEqual(signals, []);
});

test("晚到原生终态可补全中断结果，同一轮的活动快照不得复活任务", async () => {
  const f = fixture({
    first: task("first", {
      status: "interrupted",
      reason: "native_process_exit",
    }),
  });
  const tasks = f.controller();
  const owner = { query: {} };
  await tasks.event(
    "thread",
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [task("first")],
    },
    owner,
  );
  assert.equal(
    (await f.storage.read()).sessions.thread.backgroundTasks.first.status,
    "interrupted",
  );
  await tasks.event(
    "thread",
    {
      type: "system",
      subtype: "task_notification",
      task_id: "first",
      status: "completed",
      summary: "native result",
    },
    owner,
  );
  assert.equal(
    (await f.storage.read()).sessions.thread.backgroundTasks.first.status,
    "completed",
  );
});

test("已记录子进程存活时保留占用，PID 启动身份改变时释放", async () => {
  const { owner } = await captureNativeProcesses(process.pid);
  for (const nativeProcess of [undefined, { ...owner, pid: 2147483647 }]) {
    const f = fixture(
      { first: task("first", { status: "unknown" }) },
      { nativeProcess, nativeChildren: [owner] },
    );
    assert.equal((await f.controller().occupancy()).thread.length, 1);
  }
  const stale = fixture(
    { first: task("first", { status: "unknown" }) },
    { nativeProcess: { ...owner, startTime: "expired" } },
  );
  assert.deepEqual(await stale.controller().occupancy(), {});
  assert.equal(
    (await stale.storage.read()).sessions.thread.backgroundTasks.first.status,
    "interrupted",
  );
});

test("取消与晚到终态并发时，失去控制连接仍保留原生终态", async () => {
  const { owner } = await captureNativeProcesses(process.pid);
  const f = fixture(
    { first: task("first", { status: "unknown" }) },
    { nativeProcess: owner },
  );
  const update = f.storage.update;
  let writes = 0;
  f.storage.update = (change) =>
    update(async (data) => {
      if (++writes === 2)
        data = {
          sessions: {
            thread: {
              ...data.sessions.thread,
              backgroundTasks: {
                first: task("first", { status: "completed" }),
              },
            },
          },
        };
      return change(data);
    });
  await invoke(f.controller(), "cancel", { taskId: "first" });
  assert.equal(
    (await f.storage.read()).sessions.thread.backgroundTasks.first.status,
    "completed",
  );
});

test("Claude 从活跃快照移除的任务在等待超时或所属连接结束后退出概览", async () => {
  const { owner } = await captureNativeProcesses(process.pid);
  const f = fixture({}, { nativeProcess: owner });
  const tasks = f.controller();
  const processOwner = { query: {} };
  await tasks.event(
    "thread",
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [task("first")],
    },
    processOwner,
  );
  await tasks.event(
    "thread",
    { type: "system", subtype: "background_tasks_changed", tasks: [] },
    processOwner,
  );
  let listed = await invoke(tasks, "list");
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].status, "unknown");

  await f.storage.update((data) => ({
    ...data,
    sessions: {
      ...data.sessions,
      thread: {
        ...data.sessions.thread,
        backgroundTasks: {
          ...data.sessions.thread.backgroundTasks,
          first: {
            ...data.sessions.thread.backgroundTasks.first,
            awaitingTerminalAt: Date.now() - 20_000,
          },
        },
      },
    },
  }));
  listed = await invoke(tasks, "list");
  assert.equal(listed.tasks.length, 0);
  assert.equal(listed.completed[0].status, "cancelled");

  const ended = fixture({}, { nativeProcess: owner });
  const endedTasks = ended.controller();
  const ephemeral = { query: {}, ended: false };
  await endedTasks.event(
    "thread",
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [task("second")],
    },
    ephemeral,
  );
  await endedTasks.event(
    "thread",
    { type: "system", subtype: "background_tasks_changed", tasks: [] },
    ephemeral,
  );
  ephemeral.ended = true;
  const afterEnd = await invoke(endedTasks, "list");
  assert.equal(afterEnd.tasks.length, 0);
  assert.equal(afterEnd.completed[0].status, "cancelled");
});
