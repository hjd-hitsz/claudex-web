import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClaudeSessionIndex } from "../src/backends/claude/session-index.mjs";
import { createStorage } from "../src/backends/storage.mjs";
import { migrateProductConfig } from "../src/product-config.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "claudex-session-index-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("Claude 索引合并并发加载，串行提交后向各客户端发布不可变快照", async (t) => {
  const directory = await fixture(t);
  const index = createClaudeSessionIndex(directory);
  const reader = createClaudeSessionIndex(directory);
  const empty = await reader.read();
  assert.deepEqual(empty, { sessions: {} });
  await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      index.update(async (data) => ({
        ...data,
        sessions: { ...data.sessions, [i]: { id: i, queue: [] } },
      })),
    ),
  );
  const saved = await index.read();
  assert.equal(Object.keys(saved.sessions).length, 24);
  assert.throws(() => saved.sessions[0].queue.push("unsaved"), TypeError);
  assert.deepEqual(empty, { sessions: {} });
  assert.deepEqual(await reader.read(), saved);
  const results = await Promise.all(
    Array.from({ length: 32 }, () => index.read()),
  );
  for (const result of results) assert.equal(result, saved);
  await assert.rejects(
    index.update(() => {
      throw new Error("fixture failure");
    }),
    /fixture failure/,
  );
  assert.equal(await index.read(), saved);
  await index.update((data) => ({ ...data, pending: undefined, saved: true }));
  assert.equal((await reader.read()).saved, true);
  assert.equal(Object.hasOwn(await index.read(), "pending"), false);
});

test("Claude 索引用磁盘版本失效，旧版替换后仍保留最新字段", async (t) => {
  const directory = await fixture(t);
  const path = join(directory, "claudex-web-index.json");
  const legacy = createStorage(path, { sessions: {} });
  const index = createClaudeSessionIndex(directory);
  await legacy.replace({ sessions: { a: { title: "old" } } });
  const old = await index.read();
  await assert.rejects(
    index.update(async (data) => {
      await legacy.replace({ sessions: { a: { title: "new" } } });
      return { ...data, older: true };
    }),
    /索引在写入期间已被替换/,
  );
  assert.notEqual(await index.read(), old);
  await index.update((data) => ({ ...data, committed: true }));
  assert.deepEqual(await legacy.read(), {
    sessions: { a: { title: "new" } },
    committed: true,
  });
  await writeFile(path, '{"sessions":');
  await assert.rejects(index.read(), SyntaxError);
  await legacy.replace({ sessions: { restored: {} } });
  assert.deepEqual(await index.read(), { sessions: { restored: {} } });
  await rm(path);
  assert.deepEqual(await index.read(), { sessions: {} });
});

test("Claude 索引重启后读取已提交版本，忽略进程崩溃留下的临时文件", async (t) => {
  const directory = await fixture(t);
  const index = createClaudeSessionIndex(directory);
  await index.update(() => ({ sessions: { initial: {} } }));
  const module = new URL(
    "../src/backends/claude/session-index.mjs",
    import.meta.url,
  );
  const source = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.promises.rename;
    fs.promises.rename = async (...args) => {
      if (process.argv[2] === "after") await rename(...args);
      process.send("at rename");
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    };
    syncBuiltinESMExports();
    const { createClaudeSessionIndex } = await import(${JSON.stringify(module.href)});
    await createClaudeSessionIndex(process.argv[1]).update((current) => ({
      ...current, sessions: { ...current.sessions, committed: {} },
    }));
  `;
  for (const phase of ["before", "after"]) {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", source, directory, phase],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const exited = once(child, "exit");
    try {
      assert.equal(
        await Promise.race([
          once(child, "message", { signal: AbortSignal.timeout(5000) }).then(
            ([message]) => message,
          ),
          exited.then(() => "exited"),
        ]),
        "at rename",
      );
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    assert.deepEqual(await createClaudeSessionIndex(directory).read(), {
      sessions:
        phase === "before" ? { initial: {} } : { initial: {}, committed: {} },
    });
  }
});

test("Claude 索引接续既有目录迁移并合并 113 MB 索引的并发读取", async (t) => {
  const root = await fixture(t);
  const legacyConfigDir = join(root, "old");
  const configDir = join(root, "new");
  const oldDirectory = join(legacyConfigDir, "backends", "claude");
  const newDirectory = join(configDir, "backends", "claude");
  const oldPath = join(oldDirectory, "codex-web-index.json");
  const path = join(newDirectory, "claudex-web-index.json");
  const body = "记录".repeat(190_000);
  const sessions = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [
      i,
      { id: i, turns: { turn: { items: [{ body, role: "assistant" }] } } },
    ]),
  );
  await mkdir(oldDirectory, { recursive: true });
  await writeFile(oldPath, JSON.stringify({ sessions, legacyField: true }));
  await migrateProductConfig({ legacyConfigDir, configDir });
  assert.ok((await stat(path)).size >= 113_000_000);
  const index = createClaudeSessionIndex(newDirectory);
  const [saved, ...others] = await Promise.all(
    Array.from({ length: 24 }, () => index.read()),
  );
  for (const other of others) assert.equal(other, saved);
  assert.deepEqual(saved, { sessions, legacyField: true });
  await index.update((data) => ({ ...data, legacyField: false }));
  const updated = await index.read();
  assert.deepEqual(updated, { sessions, legacyField: false });
  const oldReader = createStorage(path, { sessions: {} });
  assert.deepEqual(await oldReader.read(), updated);
  const handle = await readFile(oldPath, { encoding: "utf8" });
  assert.ok(handle.endsWith('"legacyField":true}'));
});
