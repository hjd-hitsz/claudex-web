import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBackgroundJobs } from "../../packages/background-terminal/background-jobs.mjs";
import { createNativeWatches } from "../../packages/background-terminal/native-watches.mjs";
import { codexBackgroundTasks } from "../src/backends/codex/background-task-views.mjs";

test("订阅交接时退出的原生终端从对应项目历史结算且只登记一次", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "claudex-native-watch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jobs = await createBackgroundJobs({ directory });
  const item = {
    type: "commandExecution",
    id: "native-call",
    processId: "4567",
    command: "npm test",
    cwd: directory,
    startedAtMs: 1000,
    status: "failed",
    exitCode: 23,
    completedAtMs: 2000,
    aggregatedOutput: "原生终端退出\n",
  };
  let closed = 0;
  const calls = [];
  const watches = createNativeWatches(
    "ws://127.0.0.1:8765",
    jobs,
    async () => ({
      async call(method, params) {
        calls.push([method, params]);
        if (method === "thread/resume") return { thread: { id: "thread" } };
        assert.equal(method, "thread/items/read");
        return { data: [{ turnId: "turn", item }] };
      },
      close() {
        closed++;
      },
    }),
  );
  t.after(() => watches.close());
  const handoff = { threadId: "thread", turnId: "turn", items: [item] };
  await Promise.all([watches.watch(handoff), watches.watch(handoff)]);
  assert.equal(closed, 1);
  assert.equal(
    calls.filter(([method]) => method === "thread/resume").length,
    1,
  );
  assert.deepEqual(calls[1], [
    "thread/items/read",
    { threadId: "thread", turnId: "turn", itemIds: ["native-call"] },
  ]);
  const [job] = jobs.list();
  assert.equal(jobs.list().length, 1);
  assert.equal(job.status, "failed");
  assert.equal(job.exitCode, 23);
  assert.equal(job.completedAt, 2000);
  assert.equal((await jobs.read("thread", job.id)).output, "原生终端退出\n");
  assert.deepEqual((await jobs.claim("thread", "owner")).jobIds, [job.id]);
});

test("历史条目缺失时通过原生终端列表结算已退出的托管原生任务，列表视图亦同步过滤", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "claudex-native-stale-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jobs = await createBackgroundJobs({ directory });
  const watches = createNativeWatches(
    "ws://127.0.0.1:8765",
    jobs,
    async () => ({
      async call(method) {
        if (method === "thread/resume") return { thread: { id: "thread" } };
        if (method === "thread/items/read") return { data: [] };
        assert.equal(method, "thread/backgroundTerminals/list");
        return { data: [], nextCursor: null };
      },
      close() {},
    }),
  );
  t.after(() => watches.close());
  await watches.watch({
    threadId: "thread",
    turnId: "turn",
    items: [
      {
        id: "gone-call",
        processId: "9999",
        command: "echo done",
        cwd: directory,
        startedAtMs: 1000,
      },
    ],
  });
  assert.equal(jobs.list()[0].status, "interrupted");

  const staleNative = await jobs.registerNative("thread", "turn-2", {
    id: "stale-call",
    processId: "8888",
    command: "echo stale",
    cwd: directory,
    startedAtMs: 2000,
  });
  assert.equal(staleNative.status, "running");
  // 即使后台服务有遗留的 native running 记录，Codex 原生列表已无该进程时也不应在概览出现。
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { socketPath } =
    await import("../../packages/background-terminal/client.mjs");
  const server = createServer(async (req, res) => {
    const { params } = JSON.parse(
      Buffer.concat(await Array.fromAsync(req)).toString(),
    );
    res.end(JSON.stringify(await jobs.tool(params)));
  });
  server.listen(socketPath(directory));
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const views = codexBackgroundTasks(
    {
      ready: true,
      call: async (method) => {
        if (method === "thread/backgroundTerminals/list")
          return { data: [], nextCursor: null };
        if (method === "lan/conversations/activity")
          return { running: [], complete: true };
        throw new Error(`unexpected ${method}`);
      },
    },
    {
      available: true,
      directory,
      listening: () => true,
    },
    "ws://127.0.0.1:8765",
  ).backgroundViews;
  const listed = await views.get("thread/backgroundTasks/list")({
    threadId: "thread",
    includeRelated: true,
  });
  assert.deepEqual(listed.tasks, []);
});
