import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { realpath, stat } from "node:fs/promises";
import { findCli } from "../backends/cli-installation.mjs";

const execute = promisify(execFile);
const cliCache = new Map();
const MAX_CLI_CACHE = 8;

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

function statKey(resolved, info) {
  return `${resolved}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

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
  const key = statKey(resolved, before);
  const cached = cliCache.get(key);
  let hash;
  let version;
  if (cached) {
    hash = cached.hash;
    version = cached.version;
  } else {
    hash = await sha256File(resolved);
    const { stdout } = await execute(resolved, ["--version"], {
      timeout: 10000,
      maxBuffer: 65536,
    });
    version = stdout.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0];
    if (!version) throw new Error("无法识别 AGY CLI 版本");
  }
  const after = await stat(resolved);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs ||
    resolved !== (await realpath(path))
  )
    throw new Error("AGY CLI 在探测期间发生变化");
  if (!cached) {
    cliCache.set(key, { hash, version });
    if (cliCache.size > MAX_CLI_CACHE)
      cliCache.delete(cliCache.keys().next().value);
  }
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
