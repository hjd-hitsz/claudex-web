import { acquireLease } from "../../updates/lease.mjs";
import { connectIpc } from "../../ipc.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { executionEnvironment } from "../../updates/environment.mjs";
import { execFile, spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writePrivateFile } from "../../private-file.mjs";

const exec = promisify(execFile);
export const workerEntry = fileURLToPath(
  new URL("./worker-server.mjs", import.meta.url),
);

async function spawnWorker(backend, config, version, location) {
  const options = join(backend.stateDir, "worker-options.json");
  const runtimeEnv = executionEnvironment();
  await writePrivateFile(
    options,
    JSON.stringify({ backend, config, version, runtimeEnv }),
  );
  const args = [workerEntry, location.socket, options];
  const systemd = await exec("systemctl", ["--user", "show-environment"], {
    timeout: 3000,
  }).then(
    () => true,
    () => false,
  );
  if (systemd) {
    await exec(
      "systemd-run",
      [
        "--user",
        "--quiet",
        "--collect",
        `--unit=${location.unit}`,
        "--property=Type=exec",
        "--property=Restart=on-failure",
        process.execPath,
        ...args,
      ],
      { timeout: 15000 },
    );
    return;
  }
  const log = await open(join(backend.stateDir, "worker.log"), "a", 0o600);
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  } finally {
    await log.close();
  }
}

export async function launchAgyWorker(backend, config, version, location) {
  const release = await acquireLease(location.socket + ":launch");
  if (!release) return;
  try {
    const open = () =>
      connectIpc(location.socket).catch((error) => {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        return null;
      });
    let peer = await open();
    if (peer) {
      peer.close();
      return;
    }
    let failure;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        await spawnWorker(backend, config, version, location);
        failure = null;
        break;
      } catch (error) {
        failure = error;
        await delay(100);
      }
    }
    if (failure) throw failure;
    for (let attempt = 0; attempt < 200; attempt++) {
      peer = await open();
      if (peer) {
        peer.close();
        return;
      }
      await delay(50);
    }
    throw new Error("agy 执行服务启动超时，请查看 worker.log");
  } finally {
    await release();
  }
}
