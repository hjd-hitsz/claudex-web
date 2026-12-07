import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSearchRoute } from "../src/workspace/file-search-route.mjs";
import { createExchangeServiceClient } from "../src/exchange/service-client.mjs";
import { exchangeServiceLocation } from "../src/exchange/service-location.mjs";
import { serviceConfigurationDigest } from "../src/exchange/service-configuration.mjs";
import { privateDirectory, receiveIpc, sendIpc } from "../src/ipc.mjs";

const backends = [
  { id: "codex", type: "codex", enabled: true, url: "ws://127.0.0.1:8765" },
  { id: "claude", type: "claude", enabled: true },
  { id: "remote", type: "codex", enabled: true, url: "wss://example.invalid" },
  { id: "disabled", type: "claude", enabled: false },
];

test("本机搜索按后端和原生标识路由，远端、停用及非搜索请求交回所属运行时", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "file-search-route-"));
  await writeFile(join(root, "target.md"), "");
  const route = createFileSearchRoute(() => ({
    params: { backends, defaultBackendId: "claude" },
  }));
  t.after(async () => {
    await route.close();
    await rm(root, { recursive: true, force: true });
  });
  const params = { roots: [root], query: "target" };
  for (const extra of [
    {},
    { backendId: "codex" },
    { threadId: "backend:claude:session" },
    { threadId: "native-codex-id", backendId: "remote" },
  ])
    assert.equal(
      (
        await route.request({
          method: "fuzzyFileSearch",
          params: { ...params, ...extra },
        })
      ).files[0].path,
      "target.md",
    );
  for (const backendId of ["remote", "disabled", "missing"])
    assert.equal(
      route.request({
        method: "fuzzyFileSearch",
        params: { ...params, backendId },
      }),
      undefined,
    );
  assert.equal(
    route.request({ method: "fs/readDirectory", params }),
    undefined,
  );
});

test("生产 Exchange 客户端的本机文件回复直接来自 Web Worker，不向繁忙 IPC 提交搜索", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web-search-ipc-"));
  const config = { configDir: root };
  const location = exchangeServiceLocation(root);
  await privateDirectory(location.directory);
  await writeFile(join(root, "target.txt"), "");
  const state = {
    method: "lan/state",
    params: { ready: true, backends, defaultBackendId: "codex" },
  };
  const received = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    receiveIpc(socket, ({ id, method, params }) => {
      received.push(method);
      if (method === "snapshot")
        sendIpc(socket, {
          id,
          result: {
            state,
            maintenance: state,
            configurationDigest: serviceConfigurationDigest(config),
            revision: { loadedAt: Date.now() + 60_000 },
          },
        });
      else if (method === "receive") {
        sendIpc(socket, {
          event: {
            method: "exchange/client",
            params: {
              clientId: params.clientId,
              message: { id: params.message.id, result: { native: true } },
            },
          },
        });
        sendIpc(socket, { id, result: {} });
      }
    });
  });
  await new Promise((resolve) => server.listen(location.socket, resolve));
  await chmod(location.socket, 0o600);
  const replies = [],
    events = [];
  const bridge = createExchangeServiceClient({
    config,
    version: {},
    broadcast: (event) => events.push(event),
    send: (_client, message) => replies.push(message),
  });
  t.after(async () => {
    await bridge.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await bridge.connect();
  const client = {};
  await bridge.receive(client, {
    id: 1,
    method: "fuzzyFileSearch",
    params: { roots: [root], query: "target" },
  });
  assert.deepEqual(received, ["snapshot"]);
  assert.equal(replies[0].result.files[0].path, "target.txt");
  await bridge.receive(client, {
    id: 2,
    method: "fuzzyFileSearch",
    params: { backendId: "remote", roots: [root], query: "target" },
  });
  assert.deepEqual(received, ["snapshot", "receive"]);
  assert.deepEqual(replies[1].result, { native: true });
  const snapshots = events.filter(
    (event) => event.method === "lan/state",
  ).length;
  await bridge.receive(client, { id: 3, method: "lan/updates/retry" });
  assert.equal(
    events.filter((event) => event.method === "lan/state").length,
    snapshots,
  );
  assert.ok(events.some((event) => event.method === "lan/updates/state"));
});
