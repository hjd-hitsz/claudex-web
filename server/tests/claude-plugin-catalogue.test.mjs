import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudePluginCatalogue } from "../src/backends/claude/plugin-catalogue.mjs";

test("插件缓存依赖当前作用域，并在文件变化、过期或主动刷新时重读", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-plugin-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  const dataDir = join(root, "claude");
  const log = join(root, "executions");
  const settings = join(cwd, ".claude", "settings.local.json");
  await mkdir(dataDir);
  await mkdir(join(cwd, ".claude"), { recursive: true });
  const plugin = {
    id: "fixture@isolated",
    enabled: false,
    interface: { shortDescription: "Fixture description" },
    errors: [{ message: "Fixture load error" }],
  };
  const catalogue = createClaudePluginCatalogue({
    dataDir,
    executable: process.execPath,
    args: [
      "--eval",
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, "list\\n");
       console.log(${JSON.stringify(JSON.stringify([plugin]))});`,
      "--",
    ],
  });
  const read = (params) => catalogue.read({ cwd, version: "1", ...params });
  const count = async () =>
    (await readFile(log, "utf8")).trim().split("\n").length;
  t.mock.timers.enable({ apis: ["Date"] });
  const [first, concurrent] = await Promise.all([read(), read()]);
  assert.deepEqual(first, [{ ...plugin, name: plugin.id }]);
  assert.deepEqual(concurrent, first);
  assert.equal(await count(), 1);
  await read();
  assert.equal(await count(), 1);

  await writeFile(
    settings,
    JSON.stringify({ enabledPlugins: { [plugin.id]: true } }),
  );
  await read();
  assert.equal(await count(), 2);
  await writeFile(
    join(dataDir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: "fixture" } }),
  );
  await read();
  assert.equal(await count(), 3);
  await read({ version: "2" });
  assert.equal(await count(), 4);
  t.mock.timers.tick(30_000);
  await read({ version: "2" });
  assert.equal(await count(), 5);
  await read({ version: "2", refresh: true });
  assert.equal(await count(), 6);
  catalogue.invalidate();
  await read({ version: "2" });
  assert.equal(await count(), 7);
});

test("快速失败与仍在检查文件的并发读取共享错误，随后独立读取可以重试", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-plugin-concurrent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, "executions");
  const fail = join(root, "plugin-list-fails");
  const dataDir = join(root, "claude");
  await mkdir(dataDir);
  await writeFile(fail, "");
  const catalogue = createClaudePluginCatalogue({
    dataDir,
    executable: process.execPath,
    args: [
      "--eval",
      `const fs = require("node:fs");
       fs.appendFileSync(${JSON.stringify(log)}, "list\\n");
       if (fs.existsSync(${JSON.stringify(fail)})) {
         console.error("fixture plugin list failed");
         process.exitCode = 17;
       } else {
         console.log("[]");
       }`,
      "--",
    ],
  });

  const resume = Promise.withResolvers();
  const calls = 5;
  let probes = 0;
  const readdir = fs.readdir;
  t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === "/etc/claude-code/managed-settings.d") {
      probes++;
      if (probes > 1 && probes <= calls) await resume.promise;
    }
    return readdir(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const read = () => catalogue.read({ cwd: root, version: "1" });
  const requests = Array.from({ length: calls }, read);
  const settled = Promise.allSettled(requests);
  const executions = () => readFile(log, "utf8");
  try {
    const first = await requests[0].catch((error) => error);
    assert.match(first.message, /fixture plugin list failed/);
    assert.equal(await executions(), "list\n");

    // 独立读取先重试，随后让原批次的其余文件检查继续。
    await rm(fail);
    assert.deepEqual(await read(), []);
    assert.equal(await executions(), "list\nlist\n");
    resume.resolve();
    for (const result of await settled) {
      assert.equal(result.status, "rejected");
      assert.strictEqual(result.reason, first);
    }
    assert.deepEqual(await read(), []);
    assert.equal(await executions(), "list\nlist\n");
  } finally {
    resume.resolve();
    await settled;
  }
});
