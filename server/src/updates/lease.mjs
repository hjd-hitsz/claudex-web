import { createHash } from "node:crypto";
import { createServer } from "node:net";

// Linux abstract sockets release their ownership with the process, including crashes.
export async function acquireLease(key) {
  const lease = createServer((socket) => socket.destroy());
  const name =
    "\0claudex-update-" + createHash("sha256").update(key).digest("hex");
  try {
    await new Promise((resolve, reject) => {
      lease.once("error", reject);
      lease.listen(name, resolve);
    });
    return () => new Promise((resolve) => lease.close(resolve));
  } catch (error) {
    if (error.code === "EADDRINUSE") return null;
    throw error;
  }
}
