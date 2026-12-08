import { deploymentStatus as summarizeDeployment } from "../updates/status.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { createUpdateCoordinator } from "../updates/coordinator.mjs";
import { readTarget, matchesTarget } from "../updates/target.mjs";
import { runtimeRevision as readDiskRevision } from "../runtime-revision.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { connectIpc, privateDirectory } from "../ipc.mjs";
import { launchExchangeService } from "./service-launcher.mjs";
import { exchangeServiceLocation } from "./service-location.mjs";
import { MAX_RPC_MESSAGE_BYTES } from "../../../shared/rpc-limits.mjs";
import { runtimeRevision } from "../runtime-revision.mjs";
import { fileURLToPath } from "node:url";
import { serviceConfigurationDigest } from "./service-configuration.mjs";
import { createFileSearchRoute } from "../workspace/file-search-route.mjs";
import { createBackendConfiguration } from "../backends/configuration.mjs";
import { delegationSnapshot } from "./delegation-snapshot.mjs";

export function createExchangeServiceClient({
  config,
  version,
  send,
  broadcast,
  now = Date.now,
  backendWaitMs = 60000,
}) {
  const location = exchangeServiceLocation(config.configDir);
  let connection;
  let connecting;
  let reconnect;
  let closed = false;
  const clients = new Map();
  const ids = new WeakMap();
  let state = {
    method: "lan/state",
    params: { ready: false, backends: [], questions: [] },
  };
  let maintenance = { method: "lan/state", params: { ready: false } };
  const files = createFileSearchRoute(() => state);
  let exchangeUpdate = { phase: "updating" };
  let verifiedExchangeKey;
  let checking;
  let reconcileDirty = false;
  let handoff;
  let timer;
  let configuredDelegation;
  let backendWait;
  const coordinator = createUpdateCoordinator({
    config,
    version,
    changed: () => publishUpdate(),
  });
  function deploymentStatus() {
    return summarizeDeployment(coordinator.state(), exchangeUpdate);
  }
  function visibleState() {
    const deployment = deploymentStatus();
    const compatible = delegationSnapshot(state, configuredDelegation);
    return {
      ...compatible,
      params: {
        ...compatible.params,
        deployment,
        backends: (state.params.backends || []).map((b) => ({
          ...b,
          update: deployment.components[b.id],
        })),
      },
    };
  }
  function publish() {
    if (!closed) broadcast(visibleState());
  }
  function publishUpdate() {
    if (!closed)
      broadcast({ method: "lan/updates/state", params: deploymentStatus() });
  }
  async function checkExchange() {
    const peer = connection;
    const target = await readTarget(config);
    if (!peer || !target || target.withdrawn || closed) return;
    if (
      exchangeUpdate.phase === "failed" &&
      exchangeUpdate.generation === target.generation
    )
      return;
    const snapshot = await peer.call("snapshot");
    const previous = exchangeUpdate;
    exchangeUpdate = {
      generation: target.generation,
      phase: "updating",
      target: {
        generation: target.generation,
        revision: target.payload.revision,
      },
      actual: {
        pid: snapshot.pid,
        revision: snapshot.revision,
        deployment: snapshot.deployment,
      },
    };
    if (!matchesTarget(snapshot.deployment, target)) {
      if (
        (await readDiskRevision(target.payload.revision.entry)).hash !==
        target.payload.revision.hash
      )
        throw new Error("磁盘构建与部署目标不一致");
      if (snapshot.handoffProtocol !== 1)
        throw new Error(
          "当前 Exchange 缺少请求交接协议；保留原进程。升级时须先保护原生执行进程并排空已受理 RPC。",
        );
      handoff = Promise.withResolvers();
      try {
        const result = await peer.call("handoff", {}, 35000);
        if (result?.replaced === false)
          throw new Error("Exchange 尚未接受交接");
        for (
          let attempt = 0;
          !peer.socket.destroyed && attempt < 200;
          attempt++
        )
          await sleep(50);
        if (!peer.socket.destroyed) throw new Error("Exchange 交接停止超时");
        connection = undefined;
        clearTimeout(reconnect);
        await connect();
      } finally {
        handoff.resolve();
        handoff = undefined;
      }
      return;
    }
    if (snapshot.ipcVersion !== 1) throw new Error("Exchange IPC 版本未对齐");
    const enabled = snapshot.state.params.backends.filter((b) => b.enabled);
    const claude = enabled.find((b) => b.id === "claude");
    const verifiedKey = JSON.stringify({
      generation: target.generation,
      integrity: target.integrity,
      pid: snapshot.pid,
      backends: enabled.map((b) => ({
        id: b.id,
        ready: Boolean(b.ready),
        connectionStatus: b.connectionStatus ?? null,
        error: b.error ?? null,
        pendingUpdate: Boolean(b.runtime?.pendingUpdate),
        upgrading: Boolean(b.runtime?.upgrading),
        pid: b.runtime?.pid ?? null,
      })),
    });
    if (previous.phase === "synced" && verifiedExchangeKey === verifiedKey) {
      exchangeUpdate = previous;
      return;
    }
    const business = await peer.call("verify");
    if (business.pendingExecutor || business.pendingBackend) {
      if (backendWait?.generation !== target.generation)
        backendWait = { generation: target.generation, since: now() };
      const backendId = business.pendingExecutor || business.pendingBackend;
      if (now() - backendWait.since >= backendWaitMs)
        throw new Error(
          "后端连接等待超时：" + backendId + "；请检查后端配置后重试服务更新",
        );
      exchangeUpdate = {
        ...exchangeUpdate,
        phase: "updating",
        reason: business.pendingExecutor
          ? "原生执行端正在交接连接：" + business.pendingExecutor
          : "原生后端连接尚未就绪：" + business.pendingBackend,
      };
      return;
    }
    backendWait = undefined;
    if (enabled.some((b) => !business[b.id]))
      throw new Error("Exchange 必要业务读取未通过");
    verifiedExchangeKey = verifiedKey;
    exchangeUpdate = {
      ...exchangeUpdate,
      phase: "synced",
      businessRead: true,
      businessPaths: business.paths,
      protectedExecutors: claude?.runtime?.pendingUpdate
        ? [{ backendId: "claude", ...claude.runtime }]
        : [],
    };
  }
  function reconcile() {
    if (closed) return;
    if (checking) {
      reconcileDirty = true;
      return checking;
    }
    reconcileDirty = false;
    checking = Promise.allSettled([
      coordinator.reconcile(),
      checkExchange().catch((error) => {
        exchangeUpdate = {
          ...exchangeUpdate,
          phase: "failed",
          error: error.message,
          failedAt: Date.now(),
        };
      }),
    ])
      .then(() => coordinator.recordComponent("exchange", exchangeUpdate))
      .catch((error) => {
        exchangeUpdate = {
          ...exchangeUpdate,
          phase: "failed",
          error: error.message,
        };
      })
      .finally(() => {
        checking = undefined;
        publishUpdate();
        if (reconcileDirty && !closed) reconcile();
      });
    return checking;
  }
  function event(message) {
    if (message.method === "exchange/snapshot") {
      state = message.params.state;
      maintenance = message.params.maintenance;
      publish();
      reconcile();
      return;
    }
    if (message.method === "exchange/diagnostic") {
      console.error(...message.params.args);
      return;
    }
    if (message.method === "exchange/client") {
      const client = clients.get(message.params.clientId);
      if (client) send(client, message.params.message);
      return;
    }
    if (message.method === "lan/state") {
      state = message;
      publish();
      reconcile();
      return;
    }
    broadcast(message);
  }
  async function open() {
    configuredDelegation =
      await createBackendConfiguration(config).readDelegationSettings();
    const desired = await runtimeRevision(
      fileURLToPath(new URL("./service-server.mjs", import.meta.url)),
    );
    await privateDirectory(location.directory);
    const tryConnect = async () => {
      let candidate;
      candidate = await connectIpc(location.socket, (message) => {
        if (connection === candidate) event(message);
      }).catch((error) => {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        return null;
      });
      return candidate;
    };
    let peer = await tryConnect();
    if (!peer) {
      await launchExchangeService(config, version, location);
      for (let attempt = 0; !closed && !peer && attempt < 200; attempt++) {
        await delay(50);
        peer = await tryConnect();
      }
    }
    if (!peer) throw new Error("Exchange service startup timed out");
    if (closed) return peer.close();
    connection = peer;
    peer.socket.once("close", () => {
      if (connection !== peer) return;
      connection = undefined;
      state = { ...state, params: { ...state.params, ready: false } };
      publish();
      if (!closed) {
        reconnect = setTimeout(() => connect().catch(console.error), 1500);
        reconnect.unref();
      }
    });
    const snapshot = await peer.call("snapshot");
    let targetError;
    const manifest = await readTarget(config).catch((error) => {
      targetError = error;
      return null;
    });
    const changedConfig =
      snapshot.configurationDigest !== serviceConfigurationDigest(config);
    const changedCode =
      snapshot.revision?.hash !== desired.hash &&
      desired.loadedAt > (snapshot.revision?.loadedAt ?? 0);
    if (!targetError && !manifest && (changedConfig || changedCode)) {
      try {
        const disconnected = new Promise((resolve) =>
          peer.socket.once("close", resolve),
        );
        await peer.call("shutdown");
        await disconnected;
        clearTimeout(reconnect);
        return open();
      } catch (error) {
        if (changedConfig) throw error;
        throw new Error("Exchange 交接失败：" + error.message);
      }
    }
    state = snapshot.state;
    maintenance = snapshot.maintenance;
    publish();
  }
  function connect() {
    if (closed) return Promise.resolve();
    if (connecting) return connecting;
    connecting = open()
      .catch((error) => {
        connection?.close();
        connection = undefined;
        if (!closed) {
          reconnect = setTimeout(() => connect().catch(() => {}), 1500);
          reconnect.unref();
        }
        throw error;
      })
      .finally(() => {
        connecting = undefined;
      });
    return connecting;
  }
  function call(method, params) {
    if (!connection) throw new Error("Exchange service is reconnecting");
    return connection.call(method, params);
  }
  return {
    async connect() {
      await connect();
      await coordinator.start();
      if (!timer) {
        timer = setInterval(reconcile, 15000);
        timer.unref();
      }
      reconcile();
    },
    deploymentStatus,
    state: visibleState,
    maintenanceState: () => ({
      ...maintenance,
      params: { ...maintenance.params, deployment: deploymentStatus() },
    }),
    get ready() {
      return state.params.ready;
    },
    listActivity: () => call("activity"),
    async snapshot() {
      const current = connection;
      const snapshot = await call("snapshot");
      if (connection === current) {
        state = snapshot.state;
        maintenance = snapshot.maintenance;
      }
      return snapshot;
    },
    async receive(client, message) {
      if (Buffer.byteLength(JSON.stringify(message)) > MAX_RPC_MESSAGE_BYTES)
        throw new Error("单次消息过大，最大 64 MiB");
      if (message.method === "lan/updates/retry") {
        // Finish the previous attempt before opening a new one, so its late
        // rejection cannot overwrite the explicitly requested verification.
        await checking;
        backendWait = undefined;
        exchangeUpdate = { ...exchangeUpdate, phase: "updating" };
        await coordinator.retry();
        await reconcile();
        return send(client, { id: message.id, result: deploymentStatus() });
      }
      const local = files.request(message);
      if (local) return send(client, { id: message.id, result: await local });
      let clientId = ids.get(client);
      if (!clientId) {
        clientId = randomUUID();
        ids.set(client, clientId);
        clients.set(clientId, client);
      }
      if (handoff) await handoff.promise;
      if (!connection) await connect();
      return connection.call("receive", { clientId, message }, 120000);
    },
    releaseClient(client) {
      const clientId = ids.get(client);
      clients.delete(clientId);
      ids.delete(client);
      if (connection && clientId)
        call("release", { clientId }).catch(console.error);
    },
    releaseUnusedThreads() {
      if (connection) call("releaseUnused").catch(console.error);
    },
    async close() {
      closed = true;
      clearTimeout(reconnect);
      clearInterval(timer);
      try {
        await coordinator.close();
        await checking;
      } finally {
        connection?.close();
        clients.clear();
        await files.close();
      }
    },
  };
}
