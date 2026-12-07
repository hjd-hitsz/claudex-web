import test from "node:test";
import assert from "node:assert/strict";
import {
  canUseNativeDelegation,
  delegationUnavailableReason,
} from "../src/domain/delegation.js";
import { createAppState } from "../src/application/state.js";

for (const backendId of ["codex", "claude"]) {
  test(`${backendId} 委派按钮按配置和实际连接状态开放，旧快照沿用已知有效配置`, () => {
    const state = {
      nativeDelegation: true,
      backendId,
      backends: ["codex", "claude"].map((id) => ({
        id,
        name: id,
        enabled: true,
        ready: true,
      })),
      delegationSettings: {
        delegates: { codex: { enabled: true }, claude: { enabled: true } },
      },
    };
    assert.equal(canUseNativeDelegation(state), true);
    const target = backendId === "codex" ? "claude" : "codex";
    for (const patch of [
      { enabled: false },
      { ready: false },
      { ready: undefined },
    ]) {
      const next = {
        ...state,
        backends: state.backends.map((b) =>
          b.id === target ? { ...b, ...patch } : b,
        ),
      };
      assert.equal(canUseNativeDelegation(next), false);
      assert(
        delegationUnavailableReason(next).includes(
          patch.enabled === false ? "后端未启用" : "尚未连接",
        ),
      );
    }
    const disabled = {
      ...state,
      delegationSettings: { delegates: { [target]: { enabled: false } } },
    };
    assert.equal(canUseNativeDelegation(disabled), false);
    assert.match(delegationUnavailableReason(disabled), /接收委派/);
    assert.equal(
      delegationUnavailableReason({ ...state, delegationSettings: undefined }),
      "委派配置尚未取得，请重新连接；仍无法读取时在设置中重试服务更新",
    );
    assert.equal(
      canUseNativeDelegation({ ...state, delegationSettingsStatus: "syncing" }),
      true,
    );
  });
}

test("交接中的旧快照保留新对话已选择的委派模式", (t) => {
  const before = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  t.after(() => {
    globalThis.localStorage = before;
  });
  const state = createAppState();
  state.set({
    nativeDelegation: true,
    backendId: "claude",
    backends: [{ id: "codex", enabled: true, ready: true }],
    delegationSettings: { delegates: { codex: { enabled: true } } },
    delegationMode: true,
  });
  state.set({
    backends: state.get().backends,
    delegationSettingsStatus: "syncing",
  });
  assert.equal(state.get().delegationMode, true);
  state.set({
    backends: state.get().backends,
    delegationSettingsStatus: "ready",
  });
  assert.equal(canUseNativeDelegation(state.get()), true);
});

test("连接控制器接收缺字段快照时保留已知配置，新快照立即恢复状态", async (t) => {
  const { createConnection } = await import("../src/application/connection.js");
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  t.after(() => {
    globalThis.localStorage = previous;
  });
  const state = createAppState();
  const settings = { delegates: { codex: { enabled: true } } };
  const backends = [
    { id: "claude", enabled: true, ready: true },
    { id: "codex", enabled: true, ready: true },
  ];
  state.set({
    connected: true,
    nativeDelegation: true,
    delegationSettings: settings,
    backendId: "claude",
    backends,
    delegationMode: true,
  });
  const connection = createConnection({
    get: state.get,
    set: state.set,
    transport: {},
    models: {},
    records: {},
    navigation: {},
    catalog: {},
    messages: {},
    account: { reset() {} },
    compaction: {},
    events: {},
    emit() {},
    report(error) {
      throw error;
    },
  });
  const params = {
    ready: true,
    bridgeReady: true,
    nativeDelegation: true,
    backends,
    defaultBackendId: "claude",
    questions: [],
    activeTurns: {},
    compactions: {},
  };
  connection.onNotification({ method: "lan/state", params });
  assert.equal(state.get().delegationSettings, settings);
  assert.equal(state.get().delegationSettingsStatus, "ready");
  assert.equal(canUseNativeDelegation(state.get()), true);
  assert.equal(state.get().delegationMode, true);
  connection.onNotification({
    method: "lan/state",
    params: { ...params, delegationSettings: settings },
  });
  assert.equal(state.get().delegationSettingsStatus, "ready");
  assert.equal(canUseNativeDelegation(state.get()), true);
});
