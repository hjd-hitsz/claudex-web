import assert from "node:assert/strict";
import test from "node:test";
import { createBackgroundSnapshots } from "../src/application/background-snapshots.js";
test("后台列表按所有权范围合并在途读取，日志按字节追加并保留最终成功版本", async () => {
  const calls = [],
    pending = Promise.withResolvers();
  let log = 0;
  const cache = createBackgroundSnapshots({
    resourceScope: (p, t) => JSON.stringify([t, p]),
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method.endsWith("/list")) return pending.promise;
      log++;
      if (log === 1)
        return {
          status: "running",
          output: "first\n",
          logIdentity: "a",
          logRevision: "r1",
          offset: 0,
          nextOffset: 6,
          bytes: 6,
        };
      if (log === 2) {
        assert.equal(params.logOffset, 6);
        return {
          status: "completed",
          output: "last\n",
          logIdentity: "a",
          logRevision: "r2",
          offset: 6,
          nextOffset: 11,
          bytes: 11,
        };
      }
      throw Error("disconnected");
    },
  });
  const root = { threadId: "root", includeRelated: true };
  const a = cache.list(root),
    b = cache.list(root);
  assert.equal(a, b);
  pending.resolve({ tasks: [{ id: "task", owner: { id: "agent" } }] });
  await a;
  const p = { threadId: "root", taskId: "task" };
  await cache.read(p);
  const final = await cache.read(p);
  assert.equal(final.output, "first\nlast\n");
  assert.equal(final.status, "completed");
  await assert.rejects(cache.read(p), /disconnected/);
  assert.equal(cache.peek(p), final);
});
