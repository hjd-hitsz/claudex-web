import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { agyTaskStopFixture } from "../../tests/helpers/agy-task-stop-fixture.mjs";
import { createAgyBackgroundTasks } from "../src/backends/agy/background-tasks.mjs";

test("AGY 生产适配器同时呈现托管与原生任务；单项停止只调用目标 background_cancel", async (t) => {
  const f = await agyTaskStopFixture();
  t.after(() => f.close());
  const before = await f.request("thread/backgroundTasks/list");
  assert.equal(before.tasks.length, 3);
  for (const task of before.tasks)
    assert.equal(task.canStop, task.source === "managed");
  assert.match(
    before.tasks.find((t) => t.id === "native").stopReason,
    /ACP session\/cancel/,
  );
  const errors = await f.native
    .call("thread/backgroundTasks/cancel", {
      threadId: f.session.sessionId,
      taskId: "native",
    })
    .catch((e) => e);
  assert.equal(errors.code, -32601);
  await assert.rejects(
    f.request("thread/backgroundTasks/cancel", { taskId: "native" }),
    /整轮取消.*无法单独停止/,
  );
  await f.request("thread/backgroundTasks/cancel", { taskId: f.first.id });
  const after = await f.request("thread/backgroundTasks/list");
  assert.equal(
    after.completed.find((t) => t.id === f.first.id).status,
    "cancelled",
  );
  assert.equal(after.tasks.find((t) => t.id === f.second.id).status, "running");
  assert.equal(after.tasks.find((t) => t.id === "native").status, "unknown");
  assert.equal((await f.nativeAlive()).pid, f.session.pid);
  const cancelled = f.calls.filter((c) => c.name === "background_cancel");
  assert.deepEqual(
    cancelled.map((c) => [c.threadId, c.args.job_id]),
    [["executor", f.first.id]],
  );
  assert.match(
    (await f.request("thread/backgroundTasks/read", { taskId: f.first.id }))
      .output,
    /第一项/,
  );
  await assert.rejects(
    f.request("thread/backgroundTasks/cancel", { taskId: "foreign" }),
    /没有此/,
  );
  await f.release();
  const deadline = Date.now() + 5000;
  while (
    f.jobs.list("executor").find((j) => j.id === f.second.id).status ===
    "running"
  ) {
    assert(Date.now() < deadline);
    await delay(20);
  }
  const result = await f.request("thread/backgroundTasks/read", {
    taskId: f.second.id,
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /SECOND_DONE/);
  assert.equal(
    (await f.trace()).filter((r) => r.method === "session/cancel").length,
    0,
  );
  assert.equal((await f.nativeAlive()).pid, f.session.pid);
});

test("原生读取失败时托管任务仍能控制，重名标识拒绝误停", async () => {
  let stopped = 0;
  const managed = new Map([
    [
      "thread/backgroundTasks/list",
      async () => ({
        tasks: [
          { id: "job", source: "managed", status: "running", canStop: true },
        ],
      }),
    ],
    [
      "thread/backgroundTasks/cancel",
      async () => {
        stopped++;
        return {};
      },
    ],
  ]);
  const methods = createAgyBackgroundTasks({
    managed,
    store: {
      read: async () => ({}),
      session: () => ({
        nativeTasks: { same: { id: "job", status: "running" } },
      }),
    },
    sessions: {
      native: {
        refresh: async () => {
          throw new Error("native history unavailable");
        },
      },
    },
  });
  assert.equal(
    (await methods.get("thread/backgroundTasks/list")({ threadId: "main" }))
      .status,
    "partial",
  );
  await methods.get("thread/backgroundTasks/cancel")({
    threadId: "main",
    taskId: "job",
  });
  assert.equal(stopped, 1);
  const duplicate = createAgyBackgroundTasks({
    managed,
    store: {
      read: async () => ({}),
      session: () => ({
        nativeTasks: { same: { id: "job", status: "running" } },
      }),
    },
    sessions: { native: { refresh: async () => {} } },
  });
  await assert.rejects(
    duplicate.get("thread/backgroundTasks/cancel")({
      threadId: "main",
      taskId: "job",
    }),
    /标识重复/,
  );
  assert.equal(stopped, 1);
});
