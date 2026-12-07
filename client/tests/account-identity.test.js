import assert from "node:assert/strict";
import test from "node:test";
import {
  agyAccountName,
  agyAccountStatus,
} from "../src/domain/account-identity.js";
import { createAccount } from "../src/application/account.js";

test("AGY uses Gmail username, full enterprise email and native status labels", () => {
  assert.equal(agyAccountName({ email: "demo@gmail.com" }), "demo");
  assert.equal(
    agyAccountName({ email: "demo@enterprise.test" }),
    "demo@enterprise.test",
  );
  assert.equal(agyAccountName({ authMode: "apiKey" }), "API 密钥");
  assert.equal(
    agyAccountName({ status: "authRequired", email: "old@gmail.com" }),
    "登录已失效",
  );
  assert.equal(agyAccountName({ status: "loading" }), "正在读取账号…");
  assert.equal(agyAccountName({ status: "unavailable" }), "账号暂不可读");
  assert.equal(
    agyAccountStatus({ status: "stale", email: "old@gmail.com" }, true),
    "待更新",
  );
});

test("AGY refresh clears old account and quota and ignores late identities on switch", async () => {
  let state = {
    connected: true,
    backendId: "agy",
    cwd: "/fixture",
    providerId: "",
    account: { email: "old@gmail.com" },
    usage: { rateLimits: {} },
  };
  const requests = [];
  const api = createAccount({
    get: () => state,
    set: (patch) => (state = { ...state, ...patch }),
    transport: { connection: {} },
    rpc: (method, params) =>
      new Promise((resolve) => requests.push({ method, params, resolve })),
  });
  const old = api.refreshAccount();
  assert.equal(api.refreshAccount(), old);
  const next = api.refreshAccount({ invalidateIdentity: true });
  assert.equal(state.account, null);
  assert.equal(state.usage, null);
  assert.equal(requests[1].params.invalidateIdentity, true);
  requests[1].resolve({
    account: {
      type: "agy",
      status: "ready",
      email: "next@gmail.com",
      usageSupported: true,
    },
  });
  await next;
  requests[0].resolve({ account: { email: "old@gmail.com" } });
  await old;
  assert.equal(state.account.email, "next@gmail.com");
  const failing = api.refreshAccount({ force: true });
  requests[2].resolve({
    account: { type: "agy", status: "stale", email: "next@gmail.com" },
  });
  await failing;
  assert.equal(state.account.status, "stale");
});

test("AGY identity and quota stay in backend scope during project switches with loading feedback", async () => {
  let state = {
    connected: true,
    backendId: "agy",
    providerId: "",
    cwd: "/one",
  };
  const requests = [];
  const api = createAccount({
    get: () => state,
    set: (patch) => (state = { ...state, ...patch }),
    transport: { connection: {} },
    rpc: (method, params) =>
      new Promise((resolve) => requests.push({ method, params, resolve })),
  });
  const first = api.refreshAccount();
  assert.equal(state.accountLoading, true);
  state.cwd = "/two";
  assert.equal(api.refreshAccount(), first);
  requests[0].resolve({
    account: {
      type: "agy",
      status: "ready",
      email: "one@fixture.invalid",
      usageSupported: true,
    },
  });
  await first;
  assert.equal(state.accountLoading, false);
  await api.refreshAccount();
  assert.equal(requests.length, 1);
  const usage = api.refreshUsage();
  state.cwd = "/three";
  assert.equal(api.refreshUsage(), usage);
  requests[1].resolve({
    status: "ready",
    rateLimits: { windows: [{ usedPercent: 25 }] },
  });
  await usage;
  assert.equal(state.usage.status, "ready");
  const manual = api.refreshAccount({ force: true });
  assert.equal(state.account.email, "one@fixture.invalid");
  assert.equal(state.accountLoading, true);
  requests[2].resolve({
    account: { type: "agy", status: "stale", email: "one@fixture.invalid" },
  });
  await manual;
  await api.refreshAccount();
  assert.equal(state.account.status, "stale");
  assert.equal(state.accountLoading, false);
  assert.equal(requests.length, 3);
});
