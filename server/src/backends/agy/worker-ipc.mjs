import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
export {
  privateDirectory,
  receiveIpc,
  sendIpc,
  connectIpc,
} from "../../ipc.mjs";

export function workerLocation(stateDir) {
  const uid = process.getuid();
  const key = createHash("sha256")
    .update(resolve(stateDir))
    .digest("hex")
    .slice(0, 20);
  const directory = join(
    process.env.XDG_RUNTIME_DIR || tmpdir(),
    `claudex-agy-${uid}`,
  );
  return {
    directory,
    socket: join(directory, key + ".sock"),
    unit: "claudex-web-agy-" + key,
  };
}
