import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  stat,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { captureNativeProcesses } from "../../server/src/backends/claude/process-ownership.mjs";
import { readConfig } from "../../server/src/config.mjs";

const output = resolve(".cache/background-regression/occupancy");
await mkdir(output, { recursive: true });
const root = await mkdtemp("/tmp/claude-occupancy-");
const executable = execFileSync("which", ["claude"], {
  encoding: "utf8",
}).trim();
const evidence = {
  realWorker: true,
  realProcesses: true,
  systemd: false,
  modelRequests: 0,
  scenarios: [],
};
const { owner } = await captureNativeProcesses(process.pid);
const dead = { ...owner, pid: 2147483647 };
try {
  for (const scenario of ["missing-pid", "terminal", "live", "no-identity"]) {
    const dir = join(root, scenario);
    const stateDir = join(dir, "state");
    const socketPath = join(dir, "worker.sock");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const config = readConfig({
      HOME: dir,
      CLAUDEX_WEB_CONFIG_DIR: join(dir, "config"),
      DEFAULT_CWD: dir,
    });
    const backend = {
      id: "claude",
      type: "claude",
      enabled: true,
      executable,
      stateDir,
      dataDir: join(dir, "native"),
      args: [],
    };
    const task = {
      task_id: "task",
      task_type: "local_bash",
      is_backgrounded: true,
      status: scenario === "terminal" ? "completed" : "unknown",
    };
    const record = {
      sessions: {
        fixture: {
          id: "fixture",
          cwd: dir,
          turns: {},
          queue: [],
          backgroundTasks: { task },
          nativeProcess:
            scenario === "no-identity"
              ? undefined
              : scenario === "live"
                ? owner
                : dead,
        },
      },
    };
    const indexPath = join(stateDir, "claudex-web-index.json");
    await writeFile(indexPath, JSON.stringify(record));
    const child = spawn(
      process.execPath,
      [
        resolve("server/src/backends/claude/worker-server.mjs"),
        socketPath,
        stateDir,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_DATA_HOME: join(dir, "data"),
          XDG_STATE_HOME: join(dir, "state"),
          XDG_CACHE_HOME: join(dir, "cache"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let log = "";
    child.stdout.on("data", (b) => (log += b));
    child.stderr.on("data", (b) => (log += b));
    let socket;
    try {
      const deadline = Date.now() + 15000;
      while (!(await stat(socketPath).catch(() => null))) {
        if (Date.now() > deadline)
          throw new Error("IPC startup timeout: " + log);
        await delay(20);
      }
      socket = net.connect(socketPath);
      await once(socket, "connect");
      let sequence = 0,
        buffer = "";
      const pending = new Map();
      socket.on("data", (bytes) => {
        buffer += bytes;
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const m = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          const waiter = pending.get(m.id);
          if (waiter) {
            pending.delete(m.id);
            waiter(m);
          }
        }
      });
      const call = (kind, params = {}) =>
        new Promise((resolve, reject) => {
          const id = String(++sequence);
          const timeout = setTimeout(
            () => reject(new Error("IPC timeout: " + kind)),
            15000,
          );
          pending.set(id, (m) => {
            clearTimeout(timeout);
            resolve(m);
          });
          socket.write(JSON.stringify({ kind, id, ...params }) + "\n");
        });
      const initialized = await call("initialize", {
        options: { backend, config, generation: 1, runtimeEnv: {} },
      });
      assert.equal(initialized.error, undefined, JSON.stringify(initialized));
      assert.equal(
        initialized.result.state.params.ready,
        true,
        JSON.stringify(initialized),
      );
      const state = (await call("state")).result;
      const occupied = Object.keys(state.params.backgroundTasks);
      assert.deepEqual(occupied, scenario === "live" ? ["fixture"] : []);
      let blocked;
      if (scenario === "live") {
        blocked = await call("shutdown");
        assert.equal(blocked.errorCode, "EWORKERBUSY");
        // Only the isolated persisted identity changes; the real parent stays alive.
        const saved = JSON.parse(await readFile(indexPath, "utf8"));
        saved.sessions.fixture.nativeProcess = dead;
        await writeFile(indexPath, JSON.stringify(saved));
        assert.deepEqual(
          (await call("state")).result.params.backgroundTasks,
          {},
        );
      }
      const saved = JSON.parse(await readFile(indexPath, "utf8"));
      assert.equal(
        saved.sessions.fixture.backgroundTasks.task.status,
        scenario === "terminal"
          ? "completed"
          : scenario === "no-identity"
            ? "unknown"
            : "interrupted",
      );
      const exited = once(child, "exit");
      const shutdown = await call("shutdown");
      assert.equal(shutdown.error, undefined);
      await exited;
      evidence.scenarios.push({
        scenario,
        pid: child.pid,
        occupied,
        blocked,
        saved: saved.sessions.fixture.backgroundTasks.task,
        shutdown,
      });
      console.log(
        `${scenario}: occupied=${occupied.length}, status=${saved.sessions.fixture.backgroundTasks.task.status}, shutdown=accepted`,
      );
    } finally {
      socket?.destroy();
      if (child.exitCode === null) child.kill("SIGTERM");
      await writeFile(join(output, scenario + ".log"), log);
    }
  }
  evidence.passed = true;
} finally {
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await rm(root, { recursive: true, force: true });
}
