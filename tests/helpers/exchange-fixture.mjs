import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { connectIpc } from "../../server/src/backends/agy/worker-ipc.mjs";
import { exchangeServiceLocation } from "../../server/src/exchange/service-location.mjs";

export async function stopExchangeFixture(directory) {
  const { socket } = exchangeServiceLocation(directory);
  const peer = await connectIpc(socket).catch((error) => {
    if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
  });
  if (!peer) return;
  try {
    const { pid } = await peer.call("snapshot");
    const command = await readFile(`/proc/${pid}/cmdline`, "utf8");
    if (
      !command
        .split("\0")
        .includes(join(directory, "exchange-service", "options.json"))
    )
      throw new Error("Fixture service process identity mismatch");
    const closed = once(peer.socket, "close");
    process.kill(pid, "SIGTERM");
    await Promise.race([
      closed,
      delay(5000).then(() => {
        throw new Error("Isolated Exchange service did not stop");
      }),
    ]);
  } finally {
    peer.close();
  }
}

export async function registerExchangeFixtureCleanup(directory) {
  if (!process.env.NODE_TEST_CONTEXT) return;
  const { after } = await import("node:test");
  after(() => stopExchangeFixture(directory));
}
