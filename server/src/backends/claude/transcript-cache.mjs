import { readdir, stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import {
  importSessionToStore,
  InMemorySessionStore,
} from "@anthropic-ai/claude-agent-sdk";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const version = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const snapshots = new Map();
const pending = new Map();
async function optional(operation, fallback) {
  try {
    return await operation;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}
async function sources(sessionId) {
  const root = join(
    process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    "projects",
  );
  const files = new Map();
  for (const name of await optional(readdir(root), [])) {
    const directory = join(root, name);
    const main = join(directory, sessionId + ".jsonl");
    if (!(await optional(stat(main), null))?.isFile()) continue;
    const paths = [main, main.replace(/\.jsonl$/, ".meta.json")];
    const sub = join(directory, sessionId);
    for (const path of await optional(readdir(sub, { recursive: true }), []))
      if (/\.(jsonl|meta\.json)$/.test(path)) paths.push(join(sub, path));
    for (const path of paths) {
      const info = await optional(stat(path, { bigint: true }), null);
      if (info?.isFile()) files.set(path, { info, version: version(info) });
    }
  }
  return files;
}
const signature = (files) =>
  digest(
    Buffer.from(
      JSON.stringify([...files].map(([path, s]) => [path, s.version]).sort()),
    ),
  );
async function seal(files) {
  for (const [path, file] of files) {
    if (!path.endsWith(".jsonl")) continue;
    const bytes = await readFile(path);
    file.digest = digest(bytes);
    file.complete = bytes.at(-1) === 10;
  }
}
function pathFor(key, files) {
  const suffix = key.subpath
    ? `${key.sessionId}/${key.subpath}.jsonl`
    : key.sessionId + ".jsonl";
  return [...files.keys()].find((path) =>
    path.endsWith(`/${key.projectKey}/${suffix}`),
  );
}
async function incremental(previous, files) {
  if (!previous || previous.files.size !== files.size) return;
  const additions = new Map();
  for (const [path, current] of files) {
    const before = previous.files.get(path);
    if (!before) return;
    if (before.version === current.version) continue;
    const a = before.info,
      b = current.info;
    if (
      !path.endsWith(".jsonl") ||
      !before.complete ||
      a.dev !== b.dev ||
      a.ino !== b.ino ||
      b.size <= a.size
    )
      return;
    // 文件追加也可能伴随旧内容改写；校验旧字节前缀后只解析新增的完整 JSONL 行。
    const bytes = await readFile(path);
    if (
      digest(bytes.subarray(0, Number(a.size))) !== before.digest ||
      bytes.at(-1) !== 10
    )
      return;
    const entries = [];
    for (const line of bytes
      .subarray(Number(a.size))
      .toString("utf8")
      .split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        /* SDK likewise skips malformed complete records. */
      }
    }
    additions.set(path, entries);
  }
  const store = new InMemorySessionStore();
  for (const key of previous.keys) {
    const path = pathFor(key, files);
    await store.append(key, [
      ...previous.store.getEntries(key),
      ...(additions.get(path) || []),
    ]);
  }
  return { store, keys: previous.keys };
}

// SDK 持有投影规则；读取进程按原生文件版本复用导入，解析只处理已核对的追加行。
export async function cachedTranscripts(sessionId, options) {
  const cacheKey = JSON.stringify([sessionId, options?.dir]);
  if (pending.has(cacheKey)) return pending.get(cacheKey);
  const operation = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const files = await sources(sessionId);
      const revision = signature(files);
      const previous = snapshots.get(cacheKey);
      if (previous?.revision === revision) return previous;
      let result = await incremental(previous, files);
      const baseRevisions = result
        ? [...(previous.baseRevisions || []), previous.revision].slice(-8)
        : [];
      if (!result) {
        const store = new InMemorySessionStore(),
          keys = new Map();
        const append = store.append.bind(store);
        store.append = (key, entries) => {
          keys.set(JSON.stringify(key), key);
          return append(key, entries);
        };
        await importSessionToStore(sessionId, store, {
          ...options,
          includeSubagents: true,
        });
        result = { store, keys: [...keys.values()] };
      }
      await seal(files);
      if (signature(await sources(sessionId)) !== revision) continue;
      const snapshot = { ...result, files, revision, baseRevisions };
      snapshots.delete(cacheKey);
      snapshots.set(cacheKey, snapshot);
      if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
      return snapshot;
    }
    throw new Error("Claude 历史正在更新，请重试读取");
  })();
  pending.set(cacheKey, operation);
  try {
    return await operation;
  } finally {
    pending.delete(cacheKey);
  }
}
