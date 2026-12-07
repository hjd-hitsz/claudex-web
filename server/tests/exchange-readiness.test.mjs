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
import { verifyBackendBusiness } from "../src/exchange/business-verification.mjs";
import { exchangeServiceLocation } from "../src/exchange/service-location.mjs";
import { privateDirectory, receiveIpc, sendIpc } from "../src/ipc.mjs";

for (const mode of ["error", "handshake", "upgrade"])
  test(
    `backend ${mode} reaches failed, stays terminal, and supports explicit retry`,
    { timeout: 10000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "exchange-readiness-"));
      const config = readConfig({
        CLAUDEX_WEB_CONFIG_DIR: root,
        CODEX_HOME: join(root, "codex"),
        CLAUDE_CONFIG_DIR: join(root, "claude"),
        DEFAULT_CWD: root,
      });
      await createBackendConfiguration(config).save({
        id: "codex",
        type: "codex",
        enabled: false,
      });
      const target = await publishTarget(config);
      const location = exchangeServiceLocation(root);
      await privateDirectory(location.directory);
      let clock = 0,
        verifyCalls = 0,
        businessCalls = 0;
      let backend = {
        id: "codex",
        name: "Codex",
        enabled: true,
        ready: false,
        ...(mode === "error"
          ? { error: "executable missing", connectionStatus: "failed" }
          : { error: "正在重新连接…", connectionStatus: "connecting" }),
        runtime: { upgrading: mode === "upgrade" },
      };
      const state = () => ({ ready: true, backends: [backend] });
      const sockets = new Set(),
        events = [],
        waiters = [];
      let peer;
      const server = createServer((socket) => {
        peer = socket;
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
                state: { method: "lan/state", params: state() },
                maintenance: { params: {} },
              };
            assert.equal(packet.method, "verify");
            verifyCalls++;
            return verifyBackendBusiness(
              [backend],
              () => backend,
              async (_id, method) => {
                businessCalls++;
                return method === "model/list"
                  ? { data: [] }
                  : { account: null };
              },
            );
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
        now: () => clock,
        send() {},
        broadcast(event) {
          if (event.method !== "lan/updates/state") return;
          const component = event.params.components.exchange;
          events.push(component);
          for (const waiter of waiters)
            if (
              waiter.phase === component?.phase &&
              (waiter.phase !== "updating" || component.reason)
            )
              waiter.resolve(component);
        },
      });
      t.after(async () => {
        await client.close();
        for (const s of sockets) s.destroy();
        await new Promise((resolve) => server.close(resolve));
        await rm(root, { recursive: true, force: true });
      });
      const wait = (phase) =>
        new Promise((resolve) => waiters.push({ phase, resolve }));
      let failed = wait("failed");
      if (mode !== "error") {
        const waiting = wait("updating");
        await client.connect();
        await waiting;
        clock = 60000;
        sendIpc(peer, { event: { method: "lan/state", params: state() } });
      } else await client.connect();
      const failure = await failed;
      assert.match(
        failure.error,
        mode === "error" ? /executable missing/ : /等待超时/,
      );
      assert.equal(businessCalls, 0);
      const previousCalls = verifyCalls;
      // Repeated snapshots cannot reopen the terminal failure of this generation.
      for (let i = 0; i < 3; i++)
        sendIpc(peer, { event: { method: "lan/state", params: state() } });
      await client.snapshot();
      assert.equal(client.deploymentStatus().phase, "failed");
      assert.equal(verifyCalls, previousCalls);
      backend = {
        ...backend,
        ready: true,
        error: undefined,
        runtime: { upgrading: false },
      };
      await client.receive({}, { id: 1, method: "lan/updates/retry" });
      assert.equal(client.deploymentStatus().phase, "synced");
      assert.equal(businessCalls, 2);
      console.log(
        JSON.stringify({
          mode,
          failed: failure,
          verifyCalls,
          businessCalls,
          final: client.deploymentStatus().phase,
        }),
      );
    },
  );
