import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, delimiter, join } from "node:path";
import { createServiceMaintenance } from "../src/service-maintenance.mjs";
import { createMaintenanceHandler } from "../src/http/maintenance.mjs";

test("version checks merge concurrent calls and retain metadata after failure", async () => {
  let calls = 0;
  const service = createServiceMaintenance({
    config: { configDir: tmpdir() },
    version: { version: "4.0.1" },
    run: async () => ({ stdout: String(process.pid) }),
    fetchVersion: async () => {
      calls++;
      if (calls > 1) throw new Error("registry unavailable");
      return "4.0.2";
    },
  });
  await Promise.all([service.check(), service.check()]);
  assert.equal(calls, 1);
  assert.equal((await service.status()).updateAvailable, true);
  await service.check();
  const status = await service.status();
  assert.equal(status.latest, "4.0.2");
  assert.equal(status.error, "registry unavailable");
});

test("restart is independent of updates and persists a worker job", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "maintenance-test-"));
  const commands = [];
  const service = createServiceMaintenance({
    config: { configDir, port: 1234 },
    version: { version: "4.0.1" },
    run: async (command, args) => {
      commands.push([command, args]);
      return { stdout: String(process.pid) };
    },
  });
  try {
    const status = await service.start("restart");
    assert.equal(status.task.state, "restarting");
    await service.start("restart");
    assert.equal(commands.filter(([name]) => name === "systemd-run").length, 1);
    const job = JSON.parse(
      await readFile(join(configDir, "maintenance/job.json")),
    );
    assert.equal(job.action, "restart");
    assert.equal(job.port, 1234);
    assert.equal(
      job.environment.PATH.split(delimiter)[0],
      dirname(process.execPath),
    );
    assert.equal(job.environment.HOME, process.env.HOME);
    assert.equal(job.environment.CLAUDEX_WEB_CONFIG_DIR, undefined);
    assert.match(
      await readFile(join(configDir, "maintenance/worker.mjs"), "utf8"),
      /node:https/,
    );
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("failed systemd launch releases the submission gate and permits retry", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "maintenance-launch-"));
  let fail = true;
  const service = createServiceMaintenance({
    config: { configDir, port: 1234 },
    version: { version: "4.0.1" },
    run: async (command) => {
      if (command === "systemd-run" && fail) throw new Error("launch failed");
      return { stdout: String(process.pid) };
    },
  });
  try {
    await assert.rejects(service.start("restart"), /launch failed/);
    assert.equal(service.switching, false);
    assert.equal((await service.status()).task.state, "failed");
    fail = false;
    assert.equal((await service.start("restart")).task.state, "restarting");
  } finally {
    service.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

test("direct process schedules an independent worker without systemd", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "maintenance-direct-"));
  const launches = [];
  const service = createServiceMaintenance({
    config: { configDir },
    version: { version: "4.0.1" },
    run: async () => {
      throw new Error("systemd unavailable");
    },
    launch: async (...args) => launches.push(args),
  });
  try {
    const status = await service.start("restart");
    assert.equal(status.managed, false);
    assert.equal(status.task.mode, "process");
    assert.equal(launches.length, 1);
    const job = JSON.parse(
      await readFile(join(configDir, "maintenance/job.json")),
    );
    assert.equal(job.process.identity.pid, process.pid);
    assert.equal(job.process.command, process.execPath);
    assert.equal(job.process.cwd, process.cwd());
    assert.deepEqual(job.process.args, [
      ...process.execArgv,
      ...process.argv.slice(1),
    ]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("maintenance routes reject unsupported requests", async () => {
  const handler = createMaintenanceHandler({
    status: async () => ({ current: "4.0.1" }),
  });
  let code, body;
  const response = {
    setHeader() {},
    writeHead(value) {
      code = value;
    },
    end(value) {
      body = JSON.parse(value);
    },
  };
  await handler({ method: "GET" }, response, "/api/maintenance");
  assert.equal(body.current, "4.0.1");
  await handler({ method: "DELETE" }, response, "/api/maintenance/restart");
  assert.equal(code, 405);
});

test("active conversations start maintenance after protecting accepted requests", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "maintenance-busy-"));
  let launched = 0;
  const service = createServiceMaintenance({
    config: { configDir },
    version: { version: "4.0.1" },
    prepare: async () => {},
    run: async (command) => {
      if (command === "systemd-run") launched++;
      return { stdout: String(process.pid) };
    },
  });
  try {
    assert.equal((await service.start("restart")).task.state, "restarting");
    assert.equal(launched, 1);
    assert.equal(service.switching, true);
  } finally {
    service.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

test("persisted business verification failure permits an explicit restart retry", async () => {
  const configDir = await mkdtemp(
    join(tmpdir(), "maintenance-business-retry-"),
  );
  let submissions = 0;
  const service = createServiceMaintenance({
    config: { configDir, port: 1234 },
    version: { version: "4.0.1" },
    run: async (command) => {
      if (command === "systemd-run") submissions++;
      return { stdout: String(process.pid) };
    },
  });
  try {
    await service.start("restart");
    assert.equal(service.switching, true);
    await writeFile(
      join(configDir, "maintenance/status.json"),
      JSON.stringify({
        state: "failed",
        error: "exchange: fixture RPC denied",
      }),
    );
    assert.equal((await service.status()).task.state, "failed");
    assert.equal(service.switching, false);
    assert.equal((await service.start("restart")).task.state, "restarting");
    assert.equal(submissions, 2);
  } finally {
    service.close();
    await rm(configDir, { recursive: true, force: true });
  }
});
