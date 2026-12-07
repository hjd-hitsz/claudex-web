import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../src/config.mjs";
import { publishTarget } from "../src/updates/target.mjs";
import { createBackendConfiguration } from "../src/backends/configuration.mjs";
import { createExchangeServiceClient } from "../src/exchange/service-client.mjs";
import { exchangeServiceLocation } from "../src/exchange/service-location.mjs";
import { privateDirectory, receiveIpc, sendIpc } from "../src/ipc.mjs";

test(
  "an explicit retry waits for an older verification before resetting its failure",
  { timeout: 10000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "exchange-retry-"));
    const config = readConfig({
      CLAUDEX_WEB_CONFIG_DIR: root,
      CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      DEFAULT_CWD: root,
    });
    const settings = createBackendConfiguration(config);
    await settings.save({ id: "codex", type: "codex", enabled: false });
    const target = await publishTarget(config);
    const location = exchangeServiceLocation(root);
    await privateDirectory(location.directory);
    const firstFailed = Promise.withResolvers();
    const secondEntered = Promise.withResolvers();
    const secondResult = Promise.withResolvers();
    const replies = new Map();
    const sockets = new Set();
    let reads = 0;
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      receiveIpc(socket, (packet) => {
        (async () => {
          if (packet.method === "snapshot")
            return {
              pid: process.pid,
              revision: target.payload.revision,
              deployment: {
                generation: target.generation,
                integrity: target.integrity,
              },
              ipcVersion: 1,
              handoffProtocol: 1,
              state: {
                method: "lan/state",
                params: {
                  ready: true,
                  backends: [{ id: "claude", enabled: true, ready: true }],
                },
              },
              maintenance: { method: "lan/state", params: {} },
            };
          assert.equal(packet.method, "verify");
          reads++;
          if (reads === 1) throw new Error("initial rejection");
          if (reads === 2) {
            secondEntered.resolve();
            await secondResult.promise;
          }
          return { claude: true };
        })().then(
          (result) => sendIpc(socket, { id: packet.id, result }),
          (error) => sendIpc(socket, { id: packet.id, error: error.message }),
        );
      });
    });
    await new Promise((resolve) => server.listen(location.socket, resolve));
    await chmod(location.socket, 0o600);
    const client = createExchangeServiceClient({
      config,
      version: {},
      send: (_client, packet) => replies.set(packet.id, packet.result),
      broadcast: (event) => {
        if (
          event.method === "lan/updates/state" &&
          event.params.phase === "failed"
        )
          firstFailed.resolve();
      },
    });
    try {
      await client.connect();
      await firstFailed.promise;
      const older = client.receive({}, { id: 2, method: "lan/updates/retry" });
      await secondEntered.promise;
      const newer = client.receive({}, { id: 3, method: "lan/updates/retry" });
      // Both submissions overlap the older native RPC; its rejection belongs to
      // the older attempt, and the next explicit attempt must issue a fresh read.
      await new Promise((resolve) => setImmediate(resolve));
      secondResult.reject(new Error("older RPC rejection"));
      await Promise.all([older, newer]);
      assert.equal(
        replies.get(3).phase,
        "synced",
        JSON.stringify(replies.get(3)),
      );
      assert.equal(reads, 3);
    } finally {
      await client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
