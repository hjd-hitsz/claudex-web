import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function exchangeServiceLocation(configDir) {
  const key = createHash("sha256").update(resolve(configDir)).digest("hex");
  const directory = join(
    process.env.XDG_RUNTIME_DIR || tmpdir(),
    `claudex-exchange-${process.getuid()}`,
  );
  return {
    directory,
    socket: join(directory, key.slice(0, 24) + ".sock"),
    lease: `\0claudex-exchange-${process.getuid()}-${key}`,
    unit: "claudex-exchange-" + key.slice(0, 24),
  };
}
