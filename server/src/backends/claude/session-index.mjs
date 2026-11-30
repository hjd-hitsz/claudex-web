import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

function fileVersion({ dev, ino, size, mtimeNs, ctimeNs }) {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

async function existing(operation) {
  try {
    return await operation;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function freezeSnapshot(value) {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) freezeSnapshot(entry);
    Object.freeze(value);
  }
  return value;
}

export function createClaudeSessionIndex(stateDir) {
  const path = join(stateDir, "claudex-web-index.json");
  const temporary = path + ".pending";
  let snapshot;
  let refreshing;
  let writing = Promise.resolve();

  async function version() {
    const info = await existing(stat(path, { bigint: true }));
    return info && fileVersion(info);
  }

  async function readSnapshot() {
    for (;;) {
      const file = await existing(open(path, "r"));
      if (!file) {
        if ((await version()) !== null) continue;
        return { version: null, data: freezeSnapshot({ sessions: {} }) };
      }
      try {
        const before = fileVersion(await file.stat({ bigint: true }));
        const content = await file.readFile("utf8");
        if ((await version()) !== before) continue;
        return { version: before, data: freezeSnapshot(JSON.parse(content)) };
      } finally {
        await file.close();
      }
    }
  }

  async function load() {
    for (;;) {
      const current = await version();
      if (snapshot && snapshot.version === current) return snapshot.data;
      if (refreshing) {
        await refreshing;
        continue;
      }
      refreshing = readSnapshot();
      try {
        snapshot = await refreshing;
        return snapshot.data;
      } finally {
        refreshing = undefined;
      }
    }
  }

  function update(change) {
    // 同一目录的在线写入由持有 IPC socket 的 Claude Worker 串行提交。
    const operation = writing.then(async () => {
      const current = await load();
      const revision = snapshot.version;
      const next = await change(current);
      if (next === current) return current;
      const content = JSON.stringify(next, null, 2) + "\n";
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      // 复用固定的暂存路径，进程中止后留下的文件由下一次写入清理。
      await rm(temporary, { force: true });
      try {
        await writeFile(temporary, content, {
          mode: 0o600,
          flag: "wx",
          flush: true,
        });
        if ((await version()) !== revision)
          throw new Error("Claude 会话索引在写入期间已被替换");
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      return next;
    });
    writing = operation.catch(() => {});
    return operation;
  }

  return { read: () => writing.then(load), update };
}
