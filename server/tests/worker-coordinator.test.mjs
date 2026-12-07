import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile, rm, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { publishTarget, readTarget } from "../src/updates/target.mjs";
import { createUpdateCoordinator } from "../src/updates/coordinator.mjs";
import {
  workerLocation,
  privateDirectory,
  receiveIpc,
  sendIpc,
} from "../src/backends/agy/worker-ipc.mjs";
import { createBackendConfiguration } from "../src/backends/configuration.mjs";

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "coordinator-"));
  const config = {
    configDir: root,
    codexHome: join(root, "codex"),
    claudeHome: join(root, "claude"),
    upstreamUrl: "ws://localhost:1",
  };
  const cli = join(root, "agy");
  await writeFile(cli, await readFile("tests/helpers/worker-update-cli.mjs"), {
    mode: 0o700,
  });
  const settings = createBackendConfiguration(config);
  await settings.save({ id: "agy", type: "agy", enabled: true });
  const target = await publishTarget(config, { locate: async () => cli });
  const stateDir = target.payload.backends.find((b) => b.id === "agy").stateDir;
  const location = workerLocation(stateDir);
  await privateDirectory(location.directory);
  const sockets = new Set();
  const counters = { stop: 0, launch: 0 };
  const current = () => ({
    ready: true,
    revision: target.payload.revision,
    pid: 200,
    deployment: { generation: target.generation, integrity: target.integrity },
    ipcVersion: 1,
    conversationProtocol: 1,
    exchangeProtocol: 2,
    updateProtocol: 1,
    acpVersion: target.payload.acpVersion,
  });
  let actual = { ...current(), pid: 100, deployment: null };
  let failLaunch = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    receiveIpc(socket, ({ id, method, params }) => {
      let result;
      if (method === "state") result = { method: "lan/state", params: actual };
      if (method === "update/prepare") {
        counters.stop++;
        result = actual.activeTurns
          ? { replaced: false, waiting: true }
          : { replaced: true };
        if (result.replaced)
          setImmediate(() => {
            for (const s of sockets) s.end();
          });
      }
      if (method === "rpc")
        result = ["model/list", "thread/list"].includes(params.method)
          ? { data: [{ id: "fixture" }] }
          : params.method === "config/read"
            ? { config: { model: "fixture" } }
            : assert.fail(
                "deployment must use local metadata: " + params.method,
              );
      sendIpc(socket, { id, result });
    });
  });
  server.listen(location.socket);
  await once(server, "listening");
  await chmod(location.socket, 0o600);
  const options = {
    config,
    version: {},
    locate: async () => cli,
    launch: async () => {
      counters.launch++;
      if (failLaunch) throw new Error("fixture launch failed");
      actual = current();
    },
    ...overrides,
  };
  let coordinator = createUpdateCoordinator(options);
  t.after(async () => {
    await coordinator.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((r) => server.close(r));
    await rm(root, { recursive: true, force: true });
  });
  return {
    target,
    config,
    counters,
    get coordinator() {
      return coordinator;
    },
    set(patch) {
      actual = { ...actual, ...patch };
    },
    fail(value) {
      failLaunch = value;
    },
    async restart() {
      await coordinator.close();
      coordinator = createUpdateCoordinator(options);
      await coordinator.start();
    },
  };
}
for (const [name, patch] of [
  ["code-only", { revision: { hash: "old-code" } }],
  ["IPC-only with identical code", { conversationProtocol: 0 }],
])
  test(
    name + " replaces independently of another backend's occupancy",
    async (t) => {
      const f = await fixture(t);
      f.set(patch);
      // Codex's long task is outside the per-AGY state boundary.
      const codex = { activeTurns: { unchanged: "long" } };
      await f.coordinator.start();
      await f.coordinator.reconcile();
      assert.equal(f.coordinator.state().components.agy.phase, "synced");
      assert.equal(f.counters.launch, 1);
      assert.equal(codex.activeTurns.unchanged, "long");
    },
  );
test("busy Worker keeps PID, resumes after coordinator restart and withdraws without stopping", async (t) => {
  const f = await fixture(t);
  f.set({ activeTurns: { agy: "turn" } });
  await f.coordinator.start();
  assert.equal(f.coordinator.state().components.agy.phase, "protected");
  assert.equal(f.counters.launch, 0);
  await f.restart();
  assert.equal(f.counters.launch, 0);
  f.set({ activeTurns: undefined });
  await f.coordinator.reconcile();
  await f.coordinator.reconcile();
  assert.equal(f.coordinator.state().components.agy.phase, "synced");
  await publishTarget(f.config, { withdraw: true });
  await f.coordinator.reconcile();
  assert.equal(f.coordinator.state().phase, "withdrawn");
  assert.equal(f.counters.launch, 1);
});
test("failed launch remains visible and retry survives process state recovery", async (t) => {
  const f = await fixture(t);
  f.fail(true);
  await f.coordinator.start();
  assert.equal(f.coordinator.state().components.agy.phase, "failed");
  assert.match(
    f.coordinator.state().components.agy.error,
    /fixture launch failed/,
  );
  assert.ok(f.coordinator.state().components.agy.failedAt);
  f.fail(false);
  await f.restart();
  await f.coordinator.retry();
  await f.coordinator.reconcile();
  assert.equal(f.coordinator.state().components.agy.phase, "synced");
  assert.equal((await readTarget(f.config)).generation, f.target.generation);
});

test("failed CLI preflight preserves actual/target diagnostics and reports disk identity", async (t) => {
  const f = await fixture(t);
  await f.coordinator.start();
  await f.coordinator.reconcile();
  assert.equal(f.coordinator.state().components.agy.phase, "synced");
  const cli = join(f.config.configDir, "agy");
  const source = await readFile(cli, "utf8");
  await writeFile(
    cli,
    source.replace("protocolVersion: 1", "protocolVersion: 0"),
  );
  await f.coordinator.reconcile();
  const status = f.coordinator.state().components.agy;
  assert.equal(status.phase, "failed");
  assert.equal(status.actual.pid, 200);
  assert.equal(status.target.generation, f.target.generation);
  assert.notEqual(status.diskCli.hash, f.target.payload.cli.hash);
  assert.match(status.error, /ACP/);
});

test("new deployment generation isolates persisted failures from older components", async (t) => {
  const f = await fixture(t);
  const target = await publishTarget(f.config, {
    locate: async () => join(f.config.configDir, "agy"),
  });
  f.set({
    deployment: { generation: target.generation, integrity: target.integrity },
  });
  await writeFile(
    join(f.config.configDir, "updates/status.json"),
    JSON.stringify({
      generation: 1,
      phase: "failed",
      components: {
        exchange: {
          generation: 1,
          phase: "failed",
          error: "old verification failure",
        },
      },
    }),
  );
  await f.coordinator.start();
  assert.equal(f.coordinator.state().generation, target.generation);
  assert.equal(f.coordinator.state().phase, "synced");
  assert.equal(f.coordinator.state().components.agy.phase, "synced");
});

test("inotify exhaustion keeps immediate and periodic deployment verification", async (t) => {
  const f = await fixture(t, {
    interval: 20,
    watchDirectory() {
      throw Object.assign(new Error("watch limit"), { code: "EMFILE" });
    },
  });
  await f.coordinator.start();
  for (
    let attempt = 0;
    attempt < 100 && f.coordinator.state().phase !== "synced";
    attempt++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.coordinator.state().phase, "synced");
  assert.equal(f.coordinator.state().watchError.code, "EMFILE");
  assert.equal(f.counters.launch, 1);
  f.set({ deployment: null, revision: { hash: "previous" } });
  for (let attempt = 0; attempt < 100 && f.counters.launch < 2; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.counters.launch, 2);
});
