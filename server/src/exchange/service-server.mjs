import { createServer } from "node:net";
import { chmod, readFile, unlink } from "node:fs/promises";
import { createBackendManager } from "../backends/manager.mjs";
import { createConversationManager } from "../conversation-manager/manager.mjs";
import { createDelegationActivity } from "../backends/delegation/activity.mjs";
import { connectIpc, privateDirectory, receiveIpc, sendIpc } from "../ipc.mjs";
import { openExchangeMessageStore } from "./message-store.mjs";
import { exchangeServiceLocation } from "./service-location.mjs";
import { join } from "node:path";
import { runtimeRevision } from "../runtime-revision.mjs";
import { fileURLToPath } from "node:url";
import { serviceConfigurationDigest } from "./service-configuration.mjs";
import { hasBackendWork } from "../../../shared/backend-activity.mjs";

const { config, version, runtimeEnv } = JSON.parse(
  await readFile(process.argv[2], "utf8"),
);
Object.assign(process.env, runtimeEnv);
config.exchangeLedgerPath = join(
  config.configDir,
  "conversation-manager",
  "exchange.sqlite",
);
const revision = await runtimeRevision(fileURLToPath(import.meta.url));
const configurationDigest = serviceConfigurationDigest(config);
process.umask(0o077);
const location = exchangeServiceLocation(config.configDir);
await privateDirectory(location.directory);
const sockets = new Set();
const lease = createServer((socket) => socket.destroy());
await new Promise((resolve, reject) => {
  lease.once("error", reject);
  lease.listen(location.lease, resolve);
});
const stale = await connectIpc(location.socket).catch((error) => {
  if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
});
if (stale) {
  stale.close();
  throw new Error("Exchange service already running");
}
await unlink(location.socket).catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
const conversations = createConversationManager({
  configDir: config.configDir,
  storeFactory: openExchangeMessageStore,
  readRuntime: () => bridge.state().params,
  readDelegations: createDelegationActivity(
    config.configDir,
    () =>
      bridge
        .state()
        .params.backends.some(({ id, enabled }) => id === "agy" && enabled),
    config.exchangeLedgerPath,
  ),
});
const broadcast = (event) => {
  conversations.onNotification(event);
  for (const socket of sockets) sendIpc(socket, { event });
  if (
    [
      "lan/state",
      "turn/started",
      "turn/completed",
      "lan/compaction",
      "serverRequest/resolved",
    ].includes(event.method)
  )
    setImmediate(() => {
      for (const socket of sockets)
        sendIpc(socket, {
          event: {
            method: "exchange/snapshot",
            params: {
              state: bridge.state(),
              maintenance: bridge.maintenanceState(),
            },
          },
        });
    });
};
const nativeError = console.error.bind(console);
console.error = (...args) => {
  nativeError(...args);
  for (const socket of sockets)
    sendIpc(socket, {
      event: { method: "exchange/diagnostic", params: { args } },
    });
};
const bridge = createBackendManager({
  config,
  version,
  conversations,
  broadcast,
  send: (client, message) => client.deliver(message),
});
let initialized;
const ready = new Promise((resolve, reject) => {
  initialized = { resolve, reject };
});
let closing = false;
const requests = new Set();
const listener = createServer((socket) => {
  sockets.add(socket);
  const clients = new Map();
  socket.on("error", () => {});
  socket.on("close", () => {
    sockets.delete(socket);
    for (const client of clients.values()) bridge.releaseClient(client);
    clients.clear();
  });
  async function dispatch(method, params) {
    await ready;
    if (closing) throw new Error("Exchange service is stopping");
    if (method === "snapshot")
      return {
        state: bridge.state(),
        maintenance: bridge.maintenanceState(),
        pid: process.pid,
        revision,
        configurationDigest,
      };
    if (method === "shutdown") {
      if (requests.size || hasBackendWork(bridge.state().params))
        throw new Error("Exchange 服务仍有原生工作，等待空闲后更新");
      setImmediate(shutdown);
      return {};
    }
    if (method === "activity") return conversations.listActivity();
    if (method === "release") {
      const client = clients.get(params.clientId);
      if (client) {
        client.readyState = 3;
        bridge.releaseClient(client);
      }
      clients.delete(params.clientId);
      return {};
    }
    if (method === "releaseUnused") {
      bridge.releaseUnusedThreads();
      return {};
    }
    if (method !== "receive") throw new Error("Unknown Exchange IPC operation");
    let client = clients.get(params.clientId);
    if (!client) {
      client = {
        readyState: 1,
        deliver: (message) => {
          if (!message.method)
            requests.delete(JSON.stringify([params.clientId, message.id]));
          sendIpc(socket, {
            event: {
              method: "exchange/client",
              params: { clientId: params.clientId, message },
            },
          });
        },
      };
      clients.set(params.clientId, client);
    }
    const { message } = params;
    const requestKey = JSON.stringify([params.clientId, message.id]);
    if (message.method) requests.add(requestKey);
    const invoke = () => bridge.receive(client, message);
    try {
      if (message.method === "lan/files/undo")
        await conversations.trackRevert(message.params?.threadId, invoke);
      else await invoke();
    } catch (error) {
      requests.delete(requestKey);
      throw error;
    }
    return {};
  }
  receiveIpc(socket, (packet) => {
    dispatch(packet.method, packet.params).then(
      (result) => sendIpc(socket, { id: packet.id, result: result ?? null }),
      (error) => sendIpc(socket, { id: packet.id, error: error.message }),
    );
  });
});
await new Promise((resolve, reject) => {
  listener.once("error", reject);
  listener.listen(location.socket, resolve);
});
await chmod(location.socket, 0o600);
try {
  await conversations.start();
  await bridge.connect();
  initialized.resolve();
} catch (error) {
  initialized.reject(error);
  throw error;
}
async function shutdown() {
  if (closing) return;
  closing = true;
  await conversations.close();
  await bridge.close();
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => listener.close(resolve));
  await new Promise((resolve) => lease.close(resolve));
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
