import { readTarget } from "../../updates/target.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { findCli } from "../cli-installation.mjs";
import { connectIpc, privateDirectory, workerLocation } from "./worker-ipc.mjs";
import { launchAgyWorker, workerEntry } from "./worker-launcher.mjs";
import { runtimeRevision } from "../../runtime-revision.mjs";
import { hasBackendWork } from "../../../../shared/backend-activity.mjs";
import { agyCapabilities } from "../../../../shared/backend-capabilities.mjs";

export function createAgyWorkerAdapter({
  backend: initialBackend,
  config,
  version,
  send,
  broadcast,
  conversationToolEndpoint,
}) {
  let backend = initialBackend;
  const location = workerLocation(backend.stateDir);
  let connection;
  let connecting;
  let reconnect;
  let closed = false;
  let stopping = false;
  let upgradeRetry;
  let revision;
  let state = { method: "lan/state", params: { ready: false, questions: [] } };

  function compatible() {
    return (
      !conversationToolEndpoint ||
      (state.params.conversationProtocol === 1 &&
        (!conversationToolEndpoint.exchangeProtocol ||
          state.params.exchangeProtocol === 2))
    );
  }
  function publish(snapshot) {
    state = snapshot;
    broadcast(state);
  }
  function scheduleReconnect() {
    if (closed || stopping || reconnect) return;
    reconnect = setTimeout(() => {
      reconnect = undefined;
      connect().catch(() => {});
    }, 1200);
    reconnect.unref();
  }
  let stateRequest;
  let stateDirty = false;
  async function replaceWorker(peer, snapshot) {
    if (config?.configDir && (await readTarget(config))) return false;
    const desired = await (revision ||= runtimeRevision(workerEntry));
    const current = snapshot.params.revision;
    const changedCode =
      desired.hash !== current?.hash &&
      desired.loadedAt > (current?.loadedAt ?? 0);
    const changedProtocol =
      conversationToolEndpoint &&
      (snapshot.params.conversationProtocol !== 1 ||
        (conversationToolEndpoint.exchangeProtocol &&
          snapshot.params.exchangeProtocol !== 2));
    if (!changedCode && !changedProtocol) return false;
    if (closed || stopping || connection !== peer) return false;
    if (!hasBackendWork(snapshot.params)) {
      const exited = Promise.withResolvers();
      const onExit = () => exited.resolve();
      peer.socket.once("close", onExit);
      try {
        const result = await peer.call("shutdown", {
          revision: desired,
          protocolChange: Boolean(changedProtocol),
        });
        if (result?.replaced === false) throw new Error("Worker 暂未接受替换");
        await exited.promise;
        clearTimeout(reconnect);
        reconnect = undefined;
        await open();
        return true;
      } catch (error) {
        if (connection !== peer) throw error;
      } finally {
        peer.socket.off("close", onExit);
      }
    }
    clearTimeout(upgradeRetry);
    upgradeRetry = setTimeout(updateState, 1500);
    upgradeRetry.unref();
    return false;
  }
  function updateState() {
    stateDirty = true;
    if (stateRequest) return;
    const current = connection;
    if (!current) return;
    stateRequest = current
      .call("state")
      .then(async (snapshot) => {
        if (connection !== current || closed) return;
        if (!(await replaceWorker(current, snapshot))) publish(snapshot);
      })
      .catch(() => {})
      .finally(() => {
        stateRequest = undefined;
        if (stateDirty && connection === current) updateState();
      });
    stateDirty = false;
  }

  async function open() {
    await privateDirectory(location.directory);
    const event = (message) => {
      if (message.method === "lan/state") {
        updateState();
        return;
      }
      broadcast(message);
      if (
        message.id !== undefined ||
        message.method === "turn/started" ||
        message.method === "turn/completed" ||
        message.method === "thread/nativeExecution/updated" ||
        message.method === "lan/turnQueue/updated" ||
        message.method === "serverRequest/resolved" ||
        (message.method === "item/completed" &&
          message.params?.item?.delegation) ||
        message.method === "lan/compaction" ||
        message.method === "lan/files/undone"
      )
        updateState();
    };
    const tryConnect = () =>
      connectIpc(location.socket, event).catch((error) => {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        return null;
      });
    let peer = await tryConnect();
    if (!peer) {
      await launchAgyWorker(
        { ...backend, executable: await findCli("agy") },
        config,
        version,
        location,
      );
      for (let attempt = 0; !closed && attempt < 120 && !peer; attempt++) {
        await delay(50);
        peer = await tryConnect();
      }
    }
    if (!peer) throw new Error("agy 执行服务启动超时");
    if (closed) return peer.close();
    connection = peer;
    let failure;
    peer.socket.once("close", () => {
      if (connection !== peer) return;
      connection = undefined;
      publish({
        ...state,
        params: {
          ...state.params,
          ready: false,
          error: failure || "正在连接 agy 执行服务",
          connectionStatus: failure ? "failed" : "connecting",
        },
      });
      scheduleReconnect();
    });
    try {
      const snapshot = await peer.call("state");
      if (await replaceWorker(peer, snapshot)) return;
      if (conversationToolEndpoint)
        await peer.call("conversation/connect", conversationToolEndpoint);
      if (connection === peer) publish(snapshot);
    } catch (error) {
      failure = error.message;
      peer.close();
      throw error;
    }
  }
  const conversation = (method, params) => {
    if (!connection) throw new Error("agy 执行服务暂时离线");
    if (method === "deliver" && !compatible())
      return Promise.resolve({
        status: "deferred",
        safeToRetry: true,
        reason: "agy 执行服务协议等待更新",
      });
    return connection.call("conversation/" + method, params);
  };
  function connect() {
    if (closed) return Promise.resolve();
    if (connecting) return connecting;
    connecting = open()
      .catch((error) => {
        publish({
          ...state,
          params: {
            ...state.params,
            ready: false,
            error: error.message,
            connectionStatus: "failed",
          },
        });
        scheduleReconnect();
        throw error;
      })
      .finally(() => {
        connecting = undefined;
      });
    return connecting;
  }
  return {
    capabilities: agyCapabilities,
    workspaceOwner: "bridge",
    get ready() {
      return state.params.ready && !state.params.draining && compatible();
    },
    state: () => state,
    connect,
    conversationManager: {
      observeThreads: () => conversation("list"),
      readThread: (threadId) => conversation("read", { threadId }),
      deliver: (envelope) => conversation("deliver", envelope),
      reconcile: (envelope) => conversation("reconcile", envelope),
    },
    async configure(next) {
      backend = {
        ...backend,
        hiddenModels: next.hiddenModels,
      };
      if (connection) {
        const snapshot = await connection.call("configure", { backend });
        publish(snapshot);
      }
    },
    async receive(client, message) {
      try {
        if (!connection)
          throw new Error(state.params.error || "agy 执行服务尚未就绪");
        if (
          !compatible() &&
          ["thread/start", "turn/start", "thread/compact/start"].includes(
            message.method,
          )
        )
          throw new Error("agy 执行服务协议正在更新，请保留输入等待同步");
        const packet = await connection.call("rpc", message);
        if (message.method) send(client, { id: message.id, result: packet });
      } catch (error) {
        if (message.method)
          send(client, {
            id: message.id,
            error: { code: -32000, message: error.message },
          });
        else throw error;
      }
    },
    releaseClient() {},
    releaseUnusedThreads() {},
    async shutdown() {
      if (!connection) return;
      stopping = true;
      clearTimeout(upgradeRetry);
      try {
        const disconnected = new Promise((resolve) =>
          connection.socket.once("close", resolve),
        );
        await connection.call("shutdown");
        await disconnected;
      } catch (error) {
        stopping = false;
        throw error;
      }
    },
    close() {
      closed = true;
      clearTimeout(reconnect);
      clearTimeout(upgradeRetry);
      connection?.close();
    },
  };
}
