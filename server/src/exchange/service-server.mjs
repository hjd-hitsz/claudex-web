import { verifyBackendBusiness } from "./business-verification.mjs";
import { applyExecutionEnvironment } from "../updates/environment.mjs";
import { readTarget, executionConfiguration } from "../updates/target.mjs";
import { digest } from "../updates/identity.mjs";
import { createServer } from "node:net";
import { chmod, readFile, unlink } from "node:fs/promises";
import { createBackendManager } from "../backends/manager.mjs";
import { createConversationManager } from "../conversation-manager/manager.mjs";
import { createWorkActivityReader } from "./work-views.mjs";
import { connectIpc, privateDirectory, receiveIpc, sendIpc } from "../ipc.mjs";
import { openExchangeMessageStore } from "./message-store.mjs";
import { exchangeServiceLocation } from "./service-location.mjs";
import { join } from "node:path";
import { runtimeRevision } from "../runtime-revision.mjs";
import { fileURLToPath } from "node:url";
import { serviceConfigurationDigest } from "./service-configuration.mjs";
import { createRequestDrain } from "../updates/request-drain.mjs";

const { config, version, runtimeEnv } = JSON.parse(
  await readFile(process.argv[2], "utf8"),
);
applyExecutionEnvironment(runtimeEnv);
config.exchangeLedgerPath = join(
  config.configDir,
  "conversation-manager",
  "exchange.sqlite",
);
const revision = await runtimeRevision(fileURLToPath(import.meta.url));
const target = await readTarget(config);
const deployment =
  target &&
  !target.withdrawn &&
  target.payload.revision.hash === revision.hash &&
  target.payload.configuration === digest(executionConfiguration(config))
    ? { generation: target.generation, integrity: target.integrity }
    : null;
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
  readDelegations: createWorkActivityReader(config.exchangeLedgerPath),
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
const requests = new Map();
const drain = createRequestDrain("Exchange");
let preparing = false;
const listener = createServer((socket) => {
  sockets.add(socket);
  const clients = new Map();
  socket.on("error", () => {});
  socket.on("close", () => {
    sockets.delete(socket);
    for (const [id, client] of clients) {
      bridge.releaseClient(client);
      for (const [key, finish] of requests)
        if (JSON.parse(key)[0] === id) {
          finish();
          requests.delete(key);
        }
    }
    clients.clear();
  });
  async function dispatch(method, params) {
    await ready;
    if (closing) throw new Error("Exchange service is stopping");
    if (method === "snapshot")
      return {
        state: bridge.state(),
        maintenance: bridge.maintenanceState(),
        deployment,
        ipcVersion: 1,
        handoffProtocol: 1,
        requestsInFlight: drain.size,
        pid: process.pid,
        revision,
        configurationDigest,
      };
    if (method === "verify") {
      return verifyBackendBusiness(
        bridge.state().params.backends,
        (id) => bridge.state().params.backends.find((b) => b.id === id),
        (backendId, method, params) =>
          new Promise((resolve, reject) => {
            const client = {
              deliver: (packet) =>
                packet.error
                  ? reject(new Error(packet.error.message))
                  : resolve(packet.result),
            };
            Promise.resolve(
              bridge.receive(client, {
                id: 1,
                method,
                params: { ...params, backendId },
              }),
            ).catch(reject);
          }),
      );
    }
    if (method === "handoff" || method === "shutdown") {
      preparing = true;
      try {
        await drain.wait();
        await conversations.prepareHandoff();
      } catch (error) {
        preparing = false;
        throw error;
      }
      closing = true;
      setImmediate(() => shutdown(true));
      return { replaced: true, protectedNativeWork: true };
    }
    if (method === "activity") return conversations.listActivity();
    if (method === "release") {
      const client = clients.get(params.clientId);
      if (client) {
        client.readyState = 3;
        bridge.releaseClient(client);
      }
      clients.delete(params.clientId);
      for (const [key, finish] of requests)
        if (JSON.parse(key)[0] === params.clientId) {
          finish();
          requests.delete(key);
        }
      return {};
    }
    if (method === "releaseUnused") {
      bridge.releaseUnusedThreads();
      return {};
    }
    if (preparing) throw new Error("Exchange 正在交接，尚未受理此请求");
    if (method !== "receive") throw new Error("Unknown Exchange IPC operation");
    let client = clients.get(params.clientId);
    if (!client) {
      client = {
        readyState: 1,
        deliver: (message) => {
          if (!message.method) {
            const key = JSON.stringify([params.clientId, message.id]);
            requests.get(key)?.();
            requests.delete(key);
          }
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
    const tracked = Boolean(message.method && message.id !== undefined);
    const requestKey = tracked
      ? JSON.stringify([params.clientId, message.id])
      : null;
    if (tracked) {
      requests.get(requestKey)?.();
      requests.set(requestKey, drain.enter());
    }
    const invoke = () => bridge.receive(client, message);
    try {
      if (message.method === "lan/files/undo")
        await conversations.trackRevert(message.params?.threadId, invoke);
      else await invoke();
    } catch (error) {
      if (requestKey) {
        requests.get(requestKey)?.();
        requests.delete(requestKey);
      }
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
async function shutdown(prepared = false) {
  if (closing && !prepared) return;
  closing = true;
  await conversations.close();
  await bridge.close();
  for (const socket of sockets) socket.end();
  await new Promise((resolve) => listener.close(resolve));
  await new Promise((resolve) => lease.close(resolve));
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
