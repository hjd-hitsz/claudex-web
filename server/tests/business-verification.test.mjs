import assert from "node:assert/strict";
import test from "node:test";
import { verifyBackendBusiness } from "../src/exchange/business-verification.mjs";
const backend = {
  id: "claude",
  name: "Claude Code",
  enabled: true,
  ready: true,
};
const call = async (_id, method, params) => {
  if (method === "lan/providers/list")
    return { providers: [{ id: "fixture" }] };
  if (method === "account/read")
    return {
      account: params.providerId
        ? { type: "provider", providerId: params.providerId }
        : null,
      usageSupported: false,
    };
  return { data: params.providerId ? [{ id: "fixture-model" }] : [] };
};
test("configured provider verifies without native login or quota capability", async () => {
  const result = await verifyBackendBusiness([backend], () => backend, call);
  assert.equal(result.claude, true);
  assert.deepEqual(result.paths.claude, [
    { providerId: "", account: "unavailable", modelCount: 0 },
    {
      providerId: "fixture",
      account: "available",
      modelCount: 1,
      usage: "unsupported",
    },
  ]);
});
test("native login without providers verifies its model and account path", async () => {
  const result = await verifyBackendBusiness(
    [backend],
    () => backend,
    async (_id, method) => {
      if (method === "lan/providers/list") return { providers: [] };
      if (method === "account/read")
        return { account: { type: "claude" }, usageSupported: true };
      return { data: [{ id: "native-model" }] };
    },
  );
  assert.equal(result.paths.claude[0].usage, "supported");
});
test("no native account or provider is explicitly unavailable", async () => {
  await assert.rejects(
    verifyBackendBusiness(
      [backend],
      () => backend,
      async (_id, method, params) =>
        method === "lan/providers/list"
          ? { providers: [] }
          : call(_id, method, params),
    ),
    /原生账户未登录.*配置供应商/,
  );
});
test("malformed business data and RPC rejection fail verification", async () => {
  for (const response of [{}, { data: {} }, { data: [{}] }, { data: [] }]) {
    await assert.rejects(
      verifyBackendBusiness(
        [backend],
        () => backend,
        async (id, method, params) =>
          method === "model/list" && params.providerId
            ? response
            : call(id, method, params),
      ),
      /供应商 fixture业务读取失败.*model\/list/,
    );
  }
  await assert.rejects(
    verifyBackendBusiness(
      [backend],
      () => backend,
      async () => {
        throw new Error("read failed");
      },
    ),
    /read failed/,
  );
});
test("only an explicit live handoff observation defers a failed read", async () => {
  let upgrading = false;
  const result = await verifyBackendBusiness(
    [backend],
    () => ({ ...backend, runtime: { upgrading } }),
    async () => {
      upgrading = true;
      throw new Error("connection closed");
    },
  );
  assert.deepEqual(result, { pendingExecutor: "claude" });
});
test("native handshake readiness defers reads and a ready connection verifies immediately", async () => {
  let calls = 0;
  const read = (...args) => {
    calls++;
    return call(...args);
  };
  assert.deepEqual(
    await verifyBackendBusiness(
      [{ ...backend, ready: false }],
      () => backend,
      read,
    ),
    { pendingBackend: "claude" },
  );
  assert.equal(calls, 0);
  assert.equal(
    (await verifyBackendBusiness([backend], () => backend, read)).claude,
    true,
  );
});
for (const id of ["codex", "agy"])
  test(`${id} verifies its local empty catalogue and backend read semantics`, async () => {
    assert.deepEqual(
      await verifyBackendBusiness(
        [{ ...backend, id }],
        () => backend,
        async (_id, method) =>
          ["model/list", "thread/list"].includes(method)
            ? { data: [] }
            : id === "agy"
              ? assert.fail("AGY deployment must not read accounts")
              : { account: null },
      ),
      { [id]: true },
    );
  });

test("invalid provider directories and mismatched account identities fail", async () => {
  for (const response of [
    {},
    { providers: [{}] },
    { providers: [{ id: "" }] },
    { providers: [{ id: "same" }, { id: "same" }] },
  ])
    await assert.rejects(
      verifyBackendBusiness(
        [backend],
        () => backend,
        async () => response,
      ),
      /供应商目录格式无效/,
    );
  for (const account of [
    undefined,
    [],
    { type: "unknown" },
    { type: "provider", providerId: "other" },
  ])
    await assert.rejects(
      verifyBackendBusiness(
        [backend],
        () => backend,
        async (id, method, params) =>
          method === "account/read" && params.providerId
            ? { account }
            : call(id, method, params),
      ),
      /供应商 fixture业务读取失败.*account\/read/,
    );
});

test("持续未就绪错误直接终结，升级期间才允许延后", async () => {
  let calls = 0;
  const broken = {
    ...backend,
    ready: false,
    error: "executable missing",
    runtime: { upgrading: false },
  };
  for (let i = 0; i < 3; i++)
    await assert.rejects(
      verifyBackendBusiness(
        [broken],
        () => broken,
        async () => {
          calls++;
        },
      ),
      /executable missing/,
    );
  assert.equal(calls, 0);
  assert.deepEqual(
    await verifyBackendBusiness(
      [broken],
      () => ({ ...broken, runtime: { upgrading: true } }),
      call,
    ),
    { pendingExecutor: "claude" },
  );
  console.log(
    JSON.stringify({
      scenario: "persistent backend error",
      attempts: 3,
      errors: 3,
      businessCalls: calls,
    }),
  );
});

test("适配器的连接阶段区分重连提示和持久失败，不按错误文字判断", async () => {
  const waiting = {
    ...backend,
    ready: false,
    error: "正在重新连接 Claude 后端…",
    connectionStatus: "connecting",
  };
  assert.deepEqual(
    await verifyBackendBusiness([waiting], () => waiting, call),
    { pendingBackend: "claude" },
  );
  const failed = {
    ...waiting,
    error: "executable missing",
    connectionStatus: "failed",
  };
  await assert.rejects(
    verifyBackendBusiness([failed], () => failed, call),
    /executable missing/,
  );
});
