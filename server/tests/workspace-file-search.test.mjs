import test from "node:test";
import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createFileSearch } from "../src/workspace/file-search.mjs";
import { createBackendManager } from "../src/backends/manager.mjs";
import { resourceId } from "../../shared/backend-identity.mjs";
import { createFileSearchIndex } from "../src/workspace/file-search-index.mjs";

test("同一索引缓存查询结果，原有五秒期限到期后重新核对文件", async (t) => {
  const root = await workspace(t);
  const search = createFileSearchIndex();
  t.after(() => search.close());
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const suggest = (query) => search.search({ roots: [root], query });
  assert.deepEqual((await suggest("target")).files, []);
  await write(root, "target.md");
  assert.deepEqual((await suggest("target")).files, []);
  t.mock.timers.tick(5001);
  assert.equal((await suggest("target")).files[0].path, "target.md");
  for (let i = 0; i < 40; i++) await suggest("missing" + i);
  assert.equal((await suggest("target")).files[0].path, "target.md");
});

test("符号链接密集目录在共享事件循环繁忙时仍能完成索引，保留链接类型且不递归链接", async (t) => {
  const root = await workspace(t);
  await write(root, "target/readme.md");
  await Promise.all(
    Array.from({ length: 1024 }, (_, index) =>
      symlink(join(root, "target"), join(root, `target-link-${index}`)),
    ),
  );
  await symlink(join(root, "missing"), join(root, "broken-link"));
  await symlink(root, join(root, "loop"));
  const search = createFileSearch();
  let stopped = false;
  let turns = 0;
  t.after(() => {
    stopped = true;
    search.close();
  });
  // 同步账本查询与文件索引共用事件循环；每次 I/O 让出后模拟一小段同步工作。
  function busy() {
    if (stopped) return;
    turns++;
    const until = performance.now() + 1;
    while (performance.now() < until) {}
    setImmediate(busy);
  }
  setImmediate(busy);
  const { files } = await search.search({ roots: [root], query: "target" });
  stopped = true;
  assert.equal(files.length, 60);
  assert(files.every((file) => file.match_type === "directory"));
  assert(turns < 500, `索引等待了 ${turns} 次繁忙事件循环`);
  assert.equal(
    (await search.search({ roots: [root], query: "broken-link" })).files[0]
      .match_type,
    "file",
  );
  assert.equal(
    (await search.search({ roots: [root], query: "readme" })).files.length,
    1,
  );
});

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "claudex-file-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, path, text = "") {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, text);
}

test("在结果截断前同时搜索目录和文件，并按名称、层级和模糊相关性排序", async (t) => {
  const root = await workspace(t);
  const search = createFileSearch();
  t.after(() => search.close());
  await Promise.all([
    ...Array.from({ length: 75 }, (_, index) =>
      write(root, `archive/nros${index}.py`),
    ),
    write(root, "nros_marsupial/params.py"),
    write(root, "nros_marsupial/src/nros_marsupial/planner/params.py"),
    write(root, "src/backends/claude/token-usage.mjs"),
    write(root, "src/backends/codex/token-usage.mjs"),
    write(root, "资料/分析笔记.md"),
    write(root, ".gitignore", "generated/\n"),
    write(root, "generated/target.js"),
    write(root, "src/.gitignore", "*.log\n!keep.log\n"),
    write(root, "src/keep.log"),
    write(root, "src/discard.log"),
  ]);
  await symlink(root, join(root, "loop"));
  const suggest = (query) => search.search({ roots: [root], query });
  const { files } = await suggest("nros");
  assert.equal(files.length, 60);
  assert.equal(files[0].path, "nros_marsupial");
  assert.equal(files[0].match_type, "directory");
  for (const [query, expected] of [
    ["nrosmas", "nros_marsupial"],
    ["nrosmasp", "nros_marsupial"],
    ["nms/params", "nros_marsupial/params.py"],
    ["cld/tknusg", "src/backends/claude/token-usage.mjs"],
    ["./src/backends/codex/token", "src/backends/codex/token-usage.mjs"],
    ["资料/分析", "资料/分析笔记.md"],
    ["keep.log", "src/keep.log"],
  ]) {
    assert.equal((await suggest(query)).files[0]?.path, expected, query);
  }
  assert.deepEqual((await suggest("target.js")).files, []);
  assert.deepEqual((await suggest("discard.log")).files, []);
  assert.equal((await suggest("loop")).files[0].match_type, "directory");
});

test("搜索失败后可重新读取工作区，并按根目录隔离并发索引", async (t) => {
  const root = await workspace(t);
  const search = createFileSearch();
  t.after(() => search.close());
  const first = join(root, "first");
  const second = join(root, "second");
  const suggest = (folder) =>
    search.search({ roots: [folder], query: "report" });
  await assert.rejects(suggest(first), { code: "ENOENT" });
  await write(first, "report.md");
  await write(second, "report.txt");
  const results = await Promise.all([
    suggest(first),
    suggest(second),
    suggest(first),
  ]);
  assert.deepEqual(
    results.map(({ files }) => [files[0].root, files[0].path]),
    [
      [first, "report.md"],
      [second, "report.txt"],
      [first, "report.md"],
    ],
  );
});

test("关闭搜索会结算所有在途请求并拒绝后续请求", async (t) => {
  const root = await workspace(t);
  const search = createFileSearch();
  const pending = Promise.allSettled([
    search.search({ roots: [root], query: "first" }),
    search.search({ roots: [root], query: "second" }),
  ]);
  await search.close();
  for (const result of await pending) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /搜索已关闭/);
  }
  await assert.rejects(
    search.search({ roots: [root], query: "third" }),
    /已关闭/,
  );
});

test("搜索线程失败透传原因，后续请求可创建新线程", async (t) => {
  const root = await workspace(t);
  const module = join(root, "file-search.mjs");
  const worker = join(root, "file-search-worker.mjs");
  await copyFile(
    new URL("../src/workspace/file-search.mjs", import.meta.url),
    module,
  );
  await writeFile(worker, 'throw new Error("isolated worker failure");');
  const { createFileSearch } = await import(pathToFileURL(module));
  const search = createFileSearch();
  t.after(() => search.close());
  await assert.rejects(
    search.search({ roots: [root], query: "target" }),
    /isolated worker failure/,
  );
  await writeFile(
    worker,
    `import { parentPort } from "node:worker_threads";
parentPort.on("message", ({ id }) => parentPort.postMessage({ id, result: { files: [] } }));`,
  );
  assert.deepEqual(await search.search({ roots: [root], query: "target" }), {
    files: [],
  });
});

test("网页搜索按所属工作区路由，本机两端共用搜索，Codex 可独立使用", async (t) => {
  const root = await workspace(t);
  const project = join(root, "project");
  await write(project, "target-directory/readme.md");
  const nativeCalls = [];
  const factory = ({ backend, send }) => ({
    ready: false,
    workspaceOwner: backend.id === "codex" ? "backend" : "bridge",
    state: () => ({ params: {} }),
    connect() {},
    close() {},
    receive(client, message) {
      nativeCalls.push(message.method);
      send(client, { id: message.id, result: {} });
    },
  });
  for (const enableClaude of [false, true]) {
    const backendsFile = join(root, "backends.json");
    await writeFile(
      backendsFile,
      JSON.stringify({
        backends: [
          { id: "codex", type: "codex", enabled: true },
          { id: "claude", type: "claude", enabled: enableClaude },
        ],
        providers: [],
      }),
    );
    const manager = createBackendManager({
      config: {
        configDir: root,
        claudeHome: root,
        codexHome: root,
        backendsFile,
        upstreamUrl: "ws://127.0.0.1:1",
      },
      version: {},
      send: (client, message) => client.deliver(message),
      broadcast() {},
      factories: {
        codex: factory,
        claude: factory,
        installation: { state: () => ({}) },
      },
    });
    try {
      await manager.connect();
      const suggest = (backendId, threadId) =>
        new Promise((resolve, reject) => {
          manager
            .receive(
              { readyState: 1, deliver: ({ result }) => resolve(result) },
              {
                id: 1,
                method: "fuzzyFileSearch",
                params: {
                  backendId,
                  threadId,
                  roots: [project],
                  query: "tgtdir",
                },
              },
            )
            .catch(reject);
        });
      const codex = await suggest("codex");
      assert.equal(codex.ranked, true);
      assert.equal(codex.files[0]?.path, "target-directory");
      if (enableClaude)
        assert.deepEqual(
          await suggest("claude", resourceId("claude", "session")),
          codex,
        );
    } finally {
      await manager.close();
    }
  }
  assert.deepEqual(nativeCalls, []);
});
