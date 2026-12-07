import test from "node:test";
import assert from "node:assert/strict";
import { backgroundTaskScope } from "../src/backends/codex/background-task-scope.mjs";
import { createDelegationBackgroundTasks } from "../src/backends/delegation/background-tasks.mjs";

test("backgroundTaskScope 在并发 descendants 调用间复用同一快照的 thread/read，且不跨轮缓存", async () => {
  const reads = new Map();
  const threads = {
    "child-1": { id: "child-1", parentThreadId: "mid-1", name: "子代理1" },
    "mid-1": { id: "mid-1", parentThreadId: "root-0" },
    "child-2": { id: "child-2", parentThreadId: "other-root", name: "子代理2" },
    "other-root": { id: "other-root" },
  };
  let activityCalls = 0;
  let pendingSnapshot;
  const activity = () => {
    pendingSnapshot ??= Promise.resolve().then(() => {
      activityCalls++;
      return {
        loaded: new Set(),
        running: new Set(["child-1", "child-2"]),
        complete: true,
      };
    });
    const current = pendingSnapshot;
    current.finally(() => {
      if (pendingSnapshot === current) pendingSnapshot = undefined;
    });
    return current;
  };
  const call = async (method, params) => {
    assert.equal(method, "thread/read");
    reads.set(params.threadId, (reads.get(params.threadId) ?? 0) + 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { thread: threads[params.threadId] };
  };

  const scope = backgroundTaskScope(call, activity);
  const roots = Array.from({ length: 12 }, (_, i) => `root-${i}`);
  const results = await Promise.all(roots.map((id) => scope.descendants(id)));

  assert.equal(activityCalls, 1);
  assert.equal(results[0].complete, true);
  assert.deepEqual(results[0].threads, [{ id: "child-1", label: "子代理1" }]);
  for (let i = 1; i < results.length; i++) {
    assert.equal(results[i].complete, true);
    assert.deepEqual(results[i].threads, []);
  }
  for (const id of ["child-1", "mid-1", "child-2", "other-root"]) {
    assert.equal(reads.get(id), 1, `${id} 应只读取一次`);
  }

  // 新一轮独立刷新应重新读取，不复用过期快照。
  const next = await scope.descendants("root-0");
  assert.equal(activityCalls, 2);
  assert.equal(next.complete, true);
  assert.equal(reads.get("child-1"), 2);
});

test("createDelegationBackgroundTasks.list 限制并发执行端读取数量并保持结果顺序", async () => {
  const tasks = Object.fromEntries(
    Array.from({ length: 18 }, (_, i) => [
      `task-${i}`,
      {
        id: `task-${i}`,
        parentId: "parent-1",
        target: "codex",
        steps: [{ taskSummary: `任务 ${i}` }],
        executor: { threadId: `exec-${i}`, runtimeId: "rt-1" },
      },
    ]),
  );
  let active = 0;
  let peak = 0;
  const delegation = createDelegationBackgroundTasks({
    store: { read: async () => ({ tasks }) },
    executor: {
      resolve: async () => ({ id: "codex" }),
      readHistory: async (_entry, method, params) => {
        assert.equal(method, "thread/backgroundTasks/list");
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        return {
          tasks: [{ id: `bg-${params.threadId}`, title: params.threadId }],
          completed: [],
        };
      },
    },
    resourceThreadId: (_task, id) => id,
  });

  const snapshot = await delegation.list("parent-1");
  assert.equal(snapshot.error, undefined);
  assert.ok(peak <= 6, `并发数峰值 ${peak} 不应超过 6`);
  assert.ok(peak >= 2, `应保留并发读取，实际峰值 ${peak}`);
  assert.deepEqual(
    snapshot.tasks.map((t) => t.id),
    Array.from({ length: 18 }, (_, i) => `bg-exec-${i}`),
  );
});
