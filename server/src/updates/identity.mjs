import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, realpath, stat } from "node:fs/promises";
import { findCli } from "../backends/cli-installation.mjs";

const execute = promisify(execFile);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}
export const digest = (value) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
export const sameCli = (a, b) =>
  Boolean(
    a && b && digest({ ...a, path: null }) === digest({ ...b, path: null }),
  );
export async function cliIdentity(locate = () => findCli("agy")) {
  const path = await locate();
  const resolved = await realpath(path);
  const before = await stat(resolved);
  const hash = createHash("sha256")
    .update(await readFile(resolved))
    .digest("hex");
  const { stdout } = await execute(resolved, ["--version"], {
    timeout: 10000,
    maxBuffer: 65536,
  });
  const version = stdout.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0];
  if (!version) throw new Error("无法识别 AGY CLI 版本");
  const after = await stat(resolved);
  if (
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    resolved !== (await realpath(path))
  )
    throw new Error("AGY CLI 在探测期间发生变化");
  return {
    path,
    realpath: resolved,
    device: after.dev,
    inode: after.ino,
    size: after.size,
    hash,
    version,
  };
}
