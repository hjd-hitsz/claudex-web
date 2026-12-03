import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { open, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivateFile } from "../private-file.mjs";
import { connectIpc } from "../ipc.mjs";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
export async function launchExchangeService(config, version, location) {
  const directory = join(config.configDir, "exchange-service");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const options = join(directory, "options.json");
  const runtimeEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|(?:HTTP|HTTPS|ALL|NO)_PROXY|(?:http|https|all|no)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR)|OPENAI_.*|ANTHROPIC_.*|CLAUDE_CODE_.*|CODEX_.*|CLAUDEX_.*|GEMINI_.*|GOOGLE_.*|XDG_.*|DBUS_SESSION_BUS_ADDRESS)$/.test(
        key,
      ),
    ),
  );
  await writePrivateFile(
    options,
    JSON.stringify({ config, version, runtimeEnv }),
  );
  const entry = fileURLToPath(new URL("./service-server.mjs", import.meta.url));
  const args = [entry, options];
  const systemd = await Promise.all([
    exec("systemctl", ["--user", "show-environment"], { timeout: 3000 }),
    exec("systemd-run", ["--version"], { timeout: 3000 }),
  ]).then(
    () => true,
    () => false,
  );
  if (systemd) {
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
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
      } catch (error) {
        const peer = await connectIpc(location.socket).catch((problem) => {
          if (!["ENOENT", "ECONNREFUSED"].includes(problem.code)) throw problem;
        });
        if (peer) {
          peer.close();
          return;
        }
        const { stdout } = await exec(
          "systemctl",
          [
            "--user",
            "show",
            location.unit,
            "--property=ActiveState",
            "--value",
          ],
          { timeout: 3000 },
        );
        if (
          ![
            "active",
            "activating",
            "deactivating",
            "inactive",
            "failed",
            "",
          ].includes(stdout.trim()) ||
          attempt === 59
        )
          throw error;
        await delay(100);
      }
    }
  }
  const log = await open(join(directory, "service.log"), "a", 0o600);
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
