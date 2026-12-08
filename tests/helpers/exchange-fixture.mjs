import { execFile } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { connectIpc } from "../../server/src/backends/agy/worker-ipc.mjs";
import { exchangeServiceLocation } from "../../server/src/exchange/service-location.mjs";

const exec = promisify(execFile);

async function stopTransientUnit(unit, optionsPath) {
  const unitName = `${unit}.service`;
  const inspected = await exec(
    "systemctl",
    [
      "--user",
      "show",
      unitName,
      "--property=LoadState,ActiveState,Transient,ExecStart",
    ],
    { timeout: 3000 },
  ).catch(() => null);
  if (!inspected) return;
  const fields = Object.fromEntries(
    inspected.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const index = line.indexOf("=");
        return index === -1
          ? [line, ""]
          : [line.slice(0, index), line.slice(index + 1)];
      }),
  );
  if (fields.Transient !== "yes" || !fields.ExecStart?.includes(optionsPath))
    return;
  if (["active", "activating", "reloading"].includes(fields.ActiveState)) {
    await exec("systemctl", ["--user", "stop", unitName], {
      timeout: 10000,
    }).catch(() => {});
  }
  await exec("systemctl", ["--user", "reset-failed", unitName], {
    timeout: 3000,
  }).catch(() => {});
}

export async function stopExchangeFixture(directory) {
  const { socket, unit } = exchangeServiceLocation(directory);
  const optionsPath = join(directory, "exchange-service", "options.json");
  const peer = await connectIpc(socket).catch((error) => {
    if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
  });
  try {
    if (peer) {
      const { pid } = await peer.call("snapshot");
      const command = await readFile(`/proc/${pid}/cmdline`, "utf8");
      if (!command.split("\0").includes(optionsPath))
        throw new Error("Fixture service process identity mismatch");
      const closed = once(peer.socket, "close");
      process.kill(pid, "SIGTERM");
      await Promise.race([
        closed,
        delay(5000).then(() => {
          throw new Error("Isolated Exchange service did not stop");
        }),
      ]);
    }
  } finally {
    peer?.close();
    await stopTransientUnit(unit, optionsPath);
    await unlink(socket).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function registerExchangeFixtureCleanup(directory) {
  if (!process.env.NODE_TEST_CONTEXT) return;
  const { after } = await import("node:test");
  after(() => stopExchangeFixture(directory));
}
