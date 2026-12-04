import assert from "node:assert/strict";
import test from "node:test";
import { createBackgroundListSnapshots } from "../src/backends/background-list-snapshots.mjs";

test("后台列表修订覆盖根会话、相关范围、任务与所有权，跨客户端合并且未变响应省去任务正文", async () => {
  const instances = new Map([
    ["claude", { backend: { id: "claude" }, historyIdentity: "runtime-1" }],
  ]);
  let release,
    calls = 0,
    relatedCalls = 0;
  let tasks = [{ id: "task", status: "running", owner: { id: "agent-a" } }];
  let failure = false;
  const read = createBackgroundListSnapshots({
    instances,
    instance: (id) => instances.get(id),
    delegationRequest: (_method, query) => {
      if (query.includeRelated) {
        relatedCalls++;
        return Promise.resolve({ tasks });
      }
    },
    call: async (_entry, method, params) => {
      assert.equal(method, "thread/backgroundTasks/list");
      assert.equal(params.listSnapshot, undefined);
      assert.equal(params.knownRevision, undefined);
      calls++;
      if (calls === 1)
        await new Promise((resolve) => {
          release = resolve;
        });
      if (failure) throw Error("disconnected");
      return { tasks };
    },
  });
  const query = { threadId: "claude:root", listSnapshot: true };
  const target = { backendId: "claude", nativeId: "root" };
  const first = read(query, target),
    concurrent = read(query, target);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  const a = await first;
  assert.equal(await concurrent, a);
  const same = await read({ ...query, knownRevision: a.revision }, target);
  assert.deepEqual(same, { revision: a.revision, notModified: true });
  assert.ok(JSON.stringify(same).length < JSON.stringify(a).length);
  tasks = [{ ...tasks[0], owner: { id: "agent-b" } }];
  const owner = await read({ ...query, knownRevision: a.revision }, target);
  assert.notEqual(owner.revision, a.revision);
  tasks = [{ ...tasks[0], status: "completed" }];
  const ended = await read({ ...query, knownRevision: owner.revision }, target);
  assert.notEqual(ended.revision, owner.revision);
  const related = await read(
    { ...query, includeRelated: true, knownRevision: ended.revision },
    target,
  );
  assert.equal(relatedCalls, 1);
  assert.notEqual(related.revision, ended.revision);
  const other = await read(
    { ...query, threadId: "claude:other", knownRevision: ended.revision },
    { ...target, nativeId: "other" },
  );
  assert.notEqual(other.revision, ended.revision);
  failure = true;
  await assert.rejects(read(query, target), /disconnected/);
  failure = false;
  assert.deepEqual(
    await read({ ...query, knownRevision: ended.revision }, target),
    { revision: ended.revision, notModified: true },
  );
  instances.get("claude").historyIdentity = "runtime-2";
  assert.notEqual(
    (await read({ ...query, knownRevision: ended.revision }, target)).revision,
    ended.revision,
  );
});

test("后台列表运行实例切换时拒绝旧响应，下一次读取核对新所有者", async () => {
  const entry = { backend: { id: "codex" }, historyIdentity: "old" };
  const instances = new Map([["codex", entry]]);
  const first = Promise.withResolvers();
  let count = 0;
  const read = createBackgroundListSnapshots({
    instances,
    instance: () => entry,
    delegationRequest: () => undefined,
    call: () =>
      ++count === 1 ? first.promise : Promise.resolve({ tasks: [] }),
  });
  const query = { threadId: "root", listSnapshot: true },
    target = { backendId: "codex", nativeId: "root" };
  const old = read(query, target);
  await new Promise((resolve) => setImmediate(resolve));
  entry.historyIdentity = "new";
  first.resolve({ tasks: [{ id: "old-task" }] });
  await assert.rejects(old, /运行实例已更新/);
  assert.deepEqual((await read(query, target)).tasks, []);
});
