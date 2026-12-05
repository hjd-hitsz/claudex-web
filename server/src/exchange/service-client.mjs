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

export function createExchangeServiceClient({
  config,
  version,
  send,
  broadcast,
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
  function event(message) {
    if (message.method === "exchange/snapshot") {
      state = message.params.state;
      maintenance = message.params.maintenance;
      broadcast(state);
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
    }
    broadcast(message);
  }
  async function open() {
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
      broadcast(state);
      if (!closed) {
        reconnect = setTimeout(() => connect().catch(console.error), 1500);
        reconnect.unref();
      }
    });
    const snapshot = await peer.call("snapshot");
    const changedConfig =
      snapshot.configurationDigest !== serviceConfigurationDigest(config);
    const changedCode =
      snapshot.revision?.hash !== desired.hash &&
      desired.loadedAt > (snapshot.revision?.loadedAt ?? 0);
    if (changedConfig || changedCode) {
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
        console.error("Exchange 执行服务等待空闲更新:", error.message);
      }
    }
    state = snapshot.state;
    maintenance = snapshot.maintenance;
    broadcast(state);
  }
  function connect() {
    if (closed) return Promise.resolve();
    if (connecting) return connecting;
    connecting = open().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }
  function call(method, params) {
    if (!connection) throw new Error("Exchange service is reconnecting");
    return connection.call(method, params);
  }
  return {
    connect,
    state: () => state,
    maintenanceState: () => maintenance,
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
      const local = files.request(message);
      if (local) return send(client, { id: message.id, result: await local });
      let clientId = ids.get(client);
      if (!clientId) {
        clientId = randomUUID();
        ids.set(client, clientId);
        clients.set(clientId, client);
      }
      if (!connection) throw new Error("Exchange service is reconnecting");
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
      connection?.close();
      clients.clear();
      await files.close();
    },
  };
}
