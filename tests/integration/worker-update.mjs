import { stopExchangeFixture } from "../helpers/exchange-fixture.mjs";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  symlink,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createExchangeServiceClient } from "../../server/src/exchange/service-client.mjs";
import { exchangeServiceLocation } from "../../server/src/exchange/service-location.mjs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig } from "../../server/src/config.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { publishTarget, readTarget } from "../../server/src/updates/target.mjs";
import { createUpdateCoordinator } from "../../server/src/updates/coordinator.mjs";
import {
  connectIpc,
  workerLocation,
  privateDirectory,
} from "../../server/src/backends/agy/worker-ipc.mjs";
import { launchAgyWorker } from "../../server/src/backends/agy/worker-launcher.mjs";

const output = resolve(".cache/worker-update-20261207");
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "worker-update-integration-"));
const previous = { ...process.env };
const bin = join(root, "bin");
const config = readConfig({
  HOME: join(root, "home"),
  DEFAULT_CWD: join(root, "workspace"),
  CLAUDEX_WEB_CONFIG_DIR: join(root, "config"),
  CODEX_HOME: join(root, "codex"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  CLAUDEX_WEB_PROJECTLESS_ROOT: join(root, "workspace"),
});
let coordinator;
let exchange;
let exchangeActive = false;
let peer;
const observed = [];
const locate = async () => join(bin, "agy");
async function state() {
  peer?.close();
  peer = await connectIpc(
    workerLocation(join(config.configDir, "backends/agy")).socket,
  );
  return (await peer.call("state")).params;
}
async function settle() {
  for (let attempt = 0; attempt < 5; attempt++) {
    await coordinator.reconcile();
    if (coordinator.state().components.agy?.phase === "synced") return;
  }
  throw new Error(JSON.stringify(coordinator.state()));
}
try {
  await mkdir(bin);
  await mkdir(config.defaultCwd, { recursive: true });
  await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", {
    mode: 0o700,
  });
  await symlink(process.execPath, join(bin, "node"));
  const cli = await readFile("tests/helpers/worker-update-cli.mjs", "utf8");
  await writeFile(join(bin, "v1"), cli, { mode: 0o700 });
  await writeFile(
    join(bin, "v2"),
    cli.replace('const version = "1.0.0"', 'const version = "2.0.0"'),
    { mode: 0o700 },
  );
  await symlink(join(bin, "v1"), join(bin, "agy"));
  Object.assign(process.env, {
    PATH: bin + ":" + previous.PATH,
    HOME: join(root, "home"),
    XDG_RUNTIME_DIR: root,
  });
  const settings = createBackendConfiguration(config);
  await settings.save({ id: "codex", type: "codex", enabled: false });
  await settings.save({ id: "agy", type: "agy", enabled: true });
  await publishTarget(config, { locate });
  coordinator = createUpdateCoordinator({
    config,
    version: { version: "fixture" },
    locate,
  });
  await coordinator.start();
  await settle();
  const first = await state();
  assert.equal(first.cli.version, "1.0.0");
  observed.push({
    scenario: "ordinary-process-initial",
    pid: first.pid,
    deployment: first.deployment,
  });
  // A second backend's long work is deliberately held outside the AGY coordinator.
  const otherBackend = {
    pid: process.pid,
    activeTurns: { codex: "long-task" },
  };
  await rm(join(bin, "agy"));
  await symlink(join(bin, "v2"), join(bin, "agy"));
  await settle();
  const upgraded = await state();
  assert.notEqual(upgraded.pid, first.pid);
  assert.equal(upgraded.cli.realpath, join(bin, "v2"));
  assert.equal(upgraded.cli.version, "2.0.0");
  assert.equal(otherBackend.activeTurns.codex, "long-task");
  observed.push({
    scenario: "symlink-cli-only-independent",
    pid: upgraded.pid,
    cli: upgraded.cli,
    generation: upgraded.deployment.generation,
  });
  // Competing real launchers attach to the same live Worker.
  const target = await readTarget(config);
  const backend = target.payload.backends.find((b) => b.id === "agy");
  await Promise.all(
    Array.from({ length: 4 }, () =>
      launchAgyWorker(
        { ...backend, executable: upgraded.cli.realpath },
        config,
        {},
        workerLocation(backend.stateDir),
      ),
    ),
  );
  assert.equal((await state()).pid, upgraded.pid);
  observed.push({ scenario: "multi-connection-launch", pid: upgraded.pid });
  await coordinator.close();
  coordinator = createUpdateCoordinator({ config, version: {}, locate });
  await coordinator.start();
  await settle();
  assert.equal((await state()).pid, upgraded.pid);
  observed.push({
    scenario: "coordinator-recovery",
    phase: coordinator.state().components.agy.phase,
  });
  await publishTarget(config, { withdraw: true });
  await coordinator.reconcile();
  assert.equal(coordinator.state().phase, "withdrawn");
  assert.equal((await state()).pid, upgraded.pid);
  observed.push({
    scenario: "withdrawal",
    phase: "withdrawn",
    pid: upgraded.pid,
  });
  // A stale socket is recovered after an orderly stop; launch race stays single.
  await peer.call("shutdown");
  peer.close();
  peer = undefined;
  const location = workerLocation(backend.stateDir);
  for (let attempt = 0; attempt < 100; attempt++) {
    const p = await connectIpc(location.socket).catch(() => null);
    if (!p) break;
    p.close();
    await delay(20);
  }
  await rm(location.socket, { force: true });
  await privateDirectory(location.directory);
  const residual = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import net from "node:net";import fs from "node:fs";net.createServer().listen(process.argv[1],()=>{fs.chmodSync(process.argv[1],0o600);process.send("ready")});',
      location.socket,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  await once(residual, "message");
  residual.kill("SIGKILL");
  await once(residual, "exit");
  await publishTarget(config, { locate });
  await settle();
  const recovered = await state();
  assert.notEqual(recovered.pid, upgraded.pid);
  observed.push({
    scenario: "fresh-generation-after-withdrawal",
    pid: recovered.pid,
  });
  observed.push({ scenario: "stale-socket-recovery", pid: recovered.pid });
  await coordinator.close();
  await publishTarget(config);
  exchange = createExchangeServiceClient({
    config,
    version: { version: "fixture" },
    send: () => {},
    broadcast: () => {},
  });
  exchangeActive = true;
  await exchange.connect();
  for (let attempt = 0; attempt < 100; attempt++) {
    await exchange.receive({}, { id: attempt, method: "lan/updates/retry" });
    if (exchange.deploymentStatus().phase === "synced") break;
    await delay(100);
  }
  assert.equal(
    exchange.deploymentStatus().phase,
    "synced",
    JSON.stringify(exchange.deploymentStatus()),
  );
  observed.push({
    scenario: "web-client-exchange-worker-business-gate",
    deployment: exchange.deploymentStatus(),
  });
  await exchange.close();
  exchange = undefined;
  const service = await connectIpc(
    exchangeServiceLocation(config.configDir).socket,
  );
  const stopped = new Promise((resolve) =>
    service.socket.once("close", resolve),
  );
  await service.call("shutdown");
  await stopped;
  exchangeActive = false;
  service.close();
  await writeFile(
    join(output, "integration.json"),
    JSON.stringify(
      {
        verified: observed,
        scope:
          "production Worker and ACP transport with isolated synthetic CLI; no real CLI upgrade or model calls",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify(observed, null, 2));
} finally {
  await exchange?.close();
  if (exchangeActive) await stopExchangeFixture(config.configDir);
  await coordinator?.close();
  try {
    await state();
    await peer?.call("shutdown");
  } catch {}
  peer?.close();
  process.env = previous;
  await rm(root, { recursive: true, force: true });
}
