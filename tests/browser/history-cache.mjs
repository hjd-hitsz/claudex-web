import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer as createVite } from "vite";
import { WebSocketServer } from "ws";
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
import { createSessionReader } from "../../server/src/backends/claude/history.mjs";
import { createClaudeSessions } from "../../server/src/backends/claude/sessions.mjs";
import { createStorage } from "../../server/src/backends/storage.mjs";
import {
  mapResult,
  nativeParams,
} from "../../server/src/backends/identity-mapping.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { switchComposerBackend } from "../helpers/settings-navigation.mjs";
import { verifyHistoryStorage } from "../helpers/history-cache-storage.mjs";

const output = resolve(
  process.env.HISTORY_CACHE_OUTPUT || ".cache/history-cache-browser",
);
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "history-prefix-"));
const dataDir = join(root, "claude");
const cwd = join(root, "workspace");
const project = join(dataDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
await mkdir(cwd);
await mkdir(project, { recursive: true });
const long = { id: randomUUID(), name: "长对话前缀验证", rows: [] };
const short = { id: randomUUID(), name: "短对话", rows: [] };
const md = (text) =>
  text +
  "\n\n" +
  "Isolated history payload for attribution of actual WebSocket bytes. ".repeat(
    22,
  );
function addTurn(thread, count) {
  for (const type of ["user", "assistant"]) {
    const uuid = randomUUID();
    thread.rows.push({
      type,
      uuid,
      parentUuid: thread.rows.at(-1)?.uuid ?? null,
      sessionId: thread.id,
      cwd,
      timestamp: new Date(
        1700000000000 + thread.rows.length * 1000,
      ).toISOString(),
      message: {
        role: type,
        content:
          type === "user"
            ? "隔离轮次 " + count
            : [{ type: "text", text: md("隔离答复 " + count) }],
        ...(type === "assistant" && {
          id: "msg-" + uuid,
          stop_reason: "end_turn",
        }),
      },
    });
  }
}
const write = (thread) =>
  writeFile(
    join(project, thread.id + ".jsonl"),
    thread.rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
for (let count = 1; count <= 160; count++) addTurn(long, count);
addTurn(short, 1);
await Promise.all([write(long), write(short)]);
const storage = createStorage(join(dataDir, "index.json"), {
  sessions: Object.fromEntries(
    [long, short].map(({ id, name }) => [
      id,
      {
        id,
        name,
        cwd,
        initialized: true,
        createdAt: 1700000000,
        updatedAt: 1700000500,
        turns: {},
        queue: [],
      },
    ]),
  ),
});
const readSession = createSessionReader({
  id: "claude",
  type: "claude",
  dataDir,
});
const runtime = { running: new Map(), releaseSession: async () => {} };
const events = [];
const sessions = createClaudeSessions({
  config: { defaultCwd: cwd },
  storage,
  readSession,
  runtime,
  compactions: { busy: () => false },
  notify: (...event) => events.push(event[0]),
  assertReady() {},
});
const report = { baseline: [], scenarios: {} };
const backend = {
  id: "claude",
  type: "claude",
  enabled: true,
  ready: true,
  name: "Claude Code",
  capabilities: {},
};
const projectRoot = process.cwd();
let vite, server, sockets, browser;
try {
  const fork = await sessions.request("thread/fork", {
    threadId: long.id,
    lastTurnId: long.rows[59 * 2].uuid,
    excludeTurns: true,
  });
  const branch = { id: fork.thread.id, name: "分支复用验证" };
  await sessions.request("thread/name/set", {
    threadId: branch.id,
    name: branch.name,
  });
  vite = await createVite({
    configFile: false,
    cacheDir: join(root, "vite"),
    root: join(projectRoot, "client"),
    define: { __CLAUDEX_WEB_BUILD__: JSON.stringify({ version: "4.3.2" }) },
    server: {
      middlewareMode: true,
      hmr: false,
      ws: false,
      fs: { allow: [projectRoot] },
      watch: null,
    },
  });
  server = createServer((req, res) => {
    if (!serveDemoSession(req, res)) vite.middlewares(req, res);
  });
  sockets = new WebSocketServer({
    server,
    path: "/rpc",
    perMessageDeflate: false,
  });
  const traces = [];
  const rpcResponses = new EventEmitter();
  const clients = [];
  let restrict = false;
  let simulatedTurnRequests = 0;
  const agy = {
    id: "agy",
    type: "agy",
    name: "Antigravity",
    enabled: true,
    ready: true,
    capabilities: {},
  };
  const agyThread = {
    id: long.id,
    name: "同标识的 Antigravity 对话",
    cwd,
    createdAt: 1700000000,
    updatedAt: 1700000500,
  };
  const agyItem = {
    type: "userMessage",
    id: "agy-user",
    content: [{ type: "text", text: "另一后端的独立正文" }],
  };
  const agyTurn = { id: "agy-turn", status: "completed", items: [agyItem] };
  const announce = (socket, method, params) =>
    socket.send(JSON.stringify({ method, params }));
  sockets.on("connection", (socket) => {
    const client = clients.push(socket) - 1;
    socket.send(
      JSON.stringify({
        method: "lan/state",
        params: {
          ready: true,
          defaultCwd: cwd,
          activeTurns: {},
          questions: [],
          terminals: {},
          backends: [backend, agy],
          defaultBackendId: "claude",
        },
      }),
    );
    socket.on("message", async (buffer) => {
      const { id, method, params = {} } = JSON.parse(buffer);
      if (id === undefined) return;
      const backendId =
        params.backendId ||
        (params.threadId?.startsWith("backend:agy:") ? "agy" : "claude");
      const p = nativeParams(params, backendId);
      const history = /thread\/(items|turns)\/list/.test(method);
      if (
        restrict &&
        p.threadId === long.id &&
        history &&
        method === "thread/items/list" &&
        p.limit !== 12
      ) {
        traces.push({ client, method, blocked: true });
        socket.send(
          JSON.stringify({
            id,
            error: { code: -32000, message: "完整分页被验证夹具拦截" },
          }),
        );
        return;
      }
      try {
        if (method === "thread/list" && !params.backendId) {
          const claude = mapResult(
            await sessions.request(method, p),
            "claude",
            method,
          );
          const agy = mapResult(
            { data: p.archived ? [] : [agyThread] },
            "agy",
            method,
          );
          socket.send(
            JSON.stringify({
              id,
              result: { ...claude, data: [...claude.data, ...agy.data] },
            }),
          );
          return;
        }
        if (method === "turn/start") {
          simulatedTurnRequests++;
          throw new Error("隔离验证停在回退后");
        }
        let result;
        if (backendId === "agy" && method === "thread/list")
          result = { data: [agyThread], nextCursor: null };
        else if (
          backendId === "agy" &&
          ["thread/read", "thread/resume"].includes(method)
        )
          result = { thread: agyThread };
        else if (backendId === "agy" && method === "thread/items/list")
          result = {
            data: [{ turnId: agyTurn.id, item: agyItem }],
            nextCursor: null,
          };
        else if (backendId === "agy" && method === "thread/turns/list")
          result = { data: [agyTurn], nextCursor: null };
        else if (
          [
            "thread/read",
            "thread/list",
            "thread/resume",
            "thread/items/list",
            "thread/turns/list",
            "thread/unsubscribe",
            "thread/revert",
            "thread/rollback",
            "thread/delete",
          ].includes(method)
        )
          result = await sessions.request(method, p);
        else if (method === "config/read") result = { config: {} };
        else if (method === "lan/projectless/read")
          result = { directories: {} };
        else if (method === "lan/projectModels/read") result = { projects: {} };
        else if (method === "lan/backends/list")
          result = { backends: [backend, agy] };
        else if (method === "lan/providers/list") result = { providers: [] };
        else if (method === "account/read") result = { account: null };
        else if (method === "account/rateLimits/read")
          result = { rateLimits: null };
        else if (method === "lan/delegation/tasks") result = { items: [] };
        else if (method === "thread/backgroundTasks/list")
          result = { tasks: [], completed: [], checks: [], status: "ok" };
        else result = { data: [] };
        const response = JSON.stringify({
          id,
          result: mapResult(result, backendId, method),
        });
        if (p.threadId === long.id && history)
          traces.push({
            client,
            backendId,
            method,
            itemsView: p.itemsView,
            limit: p.limit,
            cursor: Boolean(p.cursor),
            records: result.data.length,
            requestBytes: buffer.length,
            responseBytes: Buffer.byteLength(response),
          });
        socket.send(response);
        if (
          p.threadId === long.id &&
          backendId === "claude" &&
          method === "thread/turns/list" &&
          p.itemsView === "summary"
        )
          rpcResponses.emit("longSummary");
      } catch (error) {
        socket.send(
          JSON.stringify({
            id,
            error: { code: -32000, message: error.message },
          }),
        );
      }
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu", "--no-proxy-server"],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  await context.addInitScript((cwd) => {
    localStorage.setItem("cx-backend", "claude");
    localStorage.setItem("cx-projects", JSON.stringify([cwd]));
    const Native = WebSocket;
    window.WebSocket = class extends Native {
      constructor(url, ...args) {
        if (args[0] === "vite-hmr")
          return Object.assign(new EventTarget(), {
            readyState: 1,
            send() {},
            close() {},
          });
        super(url.replace(/^wss:/, "ws:"), ...args);
      }
    };
  }, cwd);
  const errors = [];
  const app = await context.newPage();
  app.on("pageerror", (error) => errors.push(error.message));
  await app.goto("http://127.0.0.1:" + server.address().port);
  await app
    .getByRole("button", { name: long.name, exact: false })
    .first()
    .waitFor();
  const open = async (thread, count, target = app) => {
    await target
      .getByRole("button", { name: thread.name, exact: false })
      .first()
      .click();
    await target.waitForFunction(
      (expected) =>
        document.querySelectorAll(".user-message").length === expected,
      count,
    );
    await target.getByRole("textbox", { name: "消息", exact: true }).waitFor();
  };
  const measure = async (label, count) => {
    const offset = traces.length;
    const summary = once(rpcResponses, "longSummary", {
      signal: AbortSignal.timeout(15000),
    });
    await Promise.all([open(long, count), summary]);
    const frames = traces.slice(offset);
    const history = frames.filter(
      (frame) =>
        frame.backendId === "claude" &&
        (frame.method === "thread/items/list" || frame.itemsView === "full"),
    );
    return {
      label,
      calls: history.length,
      requestBytes: history.reduce((sum, frame) => sum + frame.requestBytes, 0),
      responseBytes: history.reduce(
        (sum, frame) => sum + frame.responseBytes,
        0,
      ),
      stateQueryBytes: frames
        .filter((frame) => frame.itemsView === "summary")
        .map(({ requestBytes, responseBytes }) => ({
          requestBytes,
          responseBytes,
        })),
      frames,
    };
  };
  const database = "claudex-web-history";
  const nativeId = (id) => "backend:claude:" + id;
  const visit = (target) =>
    target.goto("http://127.0.0.1:" + server.address().port);
  const inspect = (target = app) =>
    target.evaluate(async (database) => {
      const request = (operation) =>
        new Promise((resolve, reject) => {
          operation.onsuccess = () => resolve(operation.result);
          operation.onerror = () => reject(operation.error);
        });
      const db = await request(indexedDB.open(database));
      try {
        const tx = db.transaction(["entries", "bodies", "state"]);
        const [entries, bodies, bytes] = await Promise.all([
          request(tx.objectStore("entries").getAll()),
          request(tx.objectStore("bodies").getAll()),
          request(tx.objectStore("state").get("bytes")),
        ]);
        return {
          entries,
          bodies: bodies.map(({ key, size, refCount }) => ({
            key,
            size,
            refCount,
          })),
          bytes,
        };
      } finally {
        db.close();
      }
    }, database);
  const entryOf = (state, id, backend = "claude") =>
    state.entries.find(({ key }) => {
      const [scope, native] = JSON.parse(key);
      return native === id && JSON.parse(scope).at(-1) === backend;
    });
  const cached = async (id, length, target = app) => {
    await target.waitForFunction(
      async ({ database, id, length }) => {
        const request = (operation) =>
          new Promise((resolve, reject) => {
            operation.onsuccess = () => resolve(operation.result);
            operation.onerror = () => reject(operation.error);
          });
        const db = await request(indexedDB.open(database));
        try {
          const entries = await request(
            db.transaction("entries").objectStore("entries").getAll(),
          );
          return entries.some(
            ({ key, refs }) =>
              JSON.parse(key)[1] === id && refs.length === length,
          );
        } finally {
          db.close();
        }
      },
      { database, id, length },
    );
    return entryOf(await inspect(target), id);
  };
  const replaceFirst = async (text) => {
    long.rows[1].message.content[0].text = md(text);
    await write(long);
  };
  const firstAnswer = async (text, target = app) => {
    const first = target.locator(".assistant-message").first();
    await first.filter({ hasText: text }).waitFor({ state: "attached" });
    await first.scrollIntoViewIfNeeded();
  };
  function oneProbe(measured) {
    assert.equal(measured.calls, 1);
    assert.deepEqual(
      measured.frames
        .filter((frame) => frame.method === "thread/items/list")
        .map((frame) => frame.limit),
      [12],
    );
    assert(!measured.frames.some((frame) => frame.blocked));
  }

  const cold = await measure("首次打开", 160);
  assert.equal(cold.calls, 4);
  await cached(long.id, 320);
  report.baseline.push(cold);
  await open(short, 1);
  await cached(short.id, 2);
  restrict = true;
  const warm = await measure("切回同一对话，完整分页被拦截", 160);
  oneProbe(warm);
  await firstAnswer("隔离答复 1");
  await app.screenshot({
    path: join(output, "warm-original-from-indexeddb.png"),
  });
  report.baseline.push(warm);
  await open(short, 1);
  addTurn(long, 161);
  await write(long);
  const appended = await measure("追加一轮后切回，完整分页被拦截", 161);
  oneProbe(appended);
  await app
    .locator(".assistant-message")
    .last()
    .filter({ hasText: "隔离答复 161" })
    .waitFor();
  await cached(long.id, 322);
  report.baseline.push(appended);
  restrict = false;

  console.log("PASS 冷开、重开和增量尾部正常");
  const beforeFork = await inspect();
  await open(branch, 60);
  await cached(branch.id, 120);
  const afterFork = await inspect();
  const parentEntry = entryOf(afterFork, long.id);
  const forkEntry = entryOf(afterFork, branch.id);
  assert.equal(new Set(forkEntry.refs.map(([, , key]) => key)).size, 120);
  assert.deepEqual(
    forkEntry.refs.map(([, , key]) => key),
    parentEntry.refs.slice(0, 120).map(([, , key]) => key),
  );
  assert.equal(afterFork.bodies.length, beforeFork.bodies.length);
  assert.equal(afterFork.bytes - beforeFork.bytes, forkEntry.size);
  assert(
    forkEntry.refs.every(
      ([, , key]) =>
        afterFork.bodies.find((body) => body.key === key).refCount ===
        beforeFork.bodies.find((body) => body.key === key).refCount + 1,
    ),
  );
  const nativeFork = await sessions.turns(branch.id);
  assert.deepEqual(
    forkEntry.refs.map(([id, turnId]) => [id, turnId]),
    nativeFork.flatMap(({ id, items }) => items.map((item) => [item.id, id])),
  );
  report.scenarios.fork = {
    sharedPayloadKeys: forkEntry.refs.length,
    bodiesBefore: beforeFork.bodies.length,
    bodiesAfter: afterFork.bodies.length,
    bytesBefore: beforeFork.bytes,
    bytesAfter: afterFork.bytes,
    forkManifestBytes: forkEntry.size,
  };

  console.log("PASS 分支共享引用及原生记录顺序正常");
  await app
    .getByRole("button", { name: "编辑上一条消息", exact: true })
    .click();
  const edit = app.getByRole("form", { name: "编辑上一条消息" });
  await edit
    .getByRole("textbox", { name: "编辑消息", exact: true })
    .fill("编辑分支的最后一轮");
  await edit.getByRole("button", { name: "发送", exact: true }).click();
  await app.getByText("隔离验证停在回退后", { exact: false }).first().waitFor();
  assert.equal(simulatedTurnRequests, 1);
  assert.equal((await sessions.turns(branch.id)).length, 59);
  assert.equal(entryOf(await inspect(), branch.id), undefined);
  await open(short, 1);
  await open(branch, 59);
  await cached(branch.id, 118);
  report.scenarios.localEdit = {
    nativeRetainedTurns: 59,
    invalidatedWithoutSocketEvent: true,
  };
  await open(short, 1);
  await replaceFirst("未收到事件的旧正文已改动");
  const outside = await measure("外部改动落在校验窗口之前", 161);
  oneProbe(outside);
  await firstAnswer("隔离答复 1");
  const reloadOffset = traces.length;
  await app.reload();
  await app.waitForFunction(
    () => document.querySelectorAll(".user-message").length === 161,
  );
  await firstAnswer("未收到事件的旧正文已改动");
  await app.screenshot({
    path: join(output, "browser-reload-authoritative.png"),
  });
  assert.equal(
    traces
      .slice(reloadOffset)
      .filter((frame) => frame.method === "thread/items/list").length,
    4,
  );
  report.scenarios.outsideWindow = {
    oldBodyReusedAfterUnobservedMutation: true,
    browserReloadUsesAuthoritativeHistory: true,
  };
  await open(short, 1);

  console.log("PASS 应用内编辑和刷新强制读取正常");
  const second = await context.newPage();
  second.on("pageerror", (error) => errors.push(error.message));
  await visit(second);
  await second
    .getByRole("button", { name: long.name, exact: false })
    .first()
    .waitFor();
  await replaceFirst("收到回退事件后的正文");
  let firstSocket = clients[1];
  announce(firstSocket, "thread/reverted", { threadId: nativeId(long.id) });
  await second.waitForFunction(
    async ({ key, database }) => {
      const db = await new Promise((resolve) => {
        const open = indexedDB.open(database);
        open.onsuccess = () => resolve(open.result);
      });
      try {
        return await new Promise((resolve) => {
          const request = db
            .transaction("entries")
            .objectStore("entries")
            .get(key);
          request.onsuccess = () => resolve(!request.result);
        });
      } finally {
        db.close();
      }
    },
    { key: parentEntry.key, database },
  );
  const raceOffset = traces.length;
  await Promise.all([open(long, 161), open(long, 161, second)]);
  await Promise.all([
    firstAnswer("收到回退事件后的正文"),
    firstAnswer("收到回退事件后的正文", second),
  ]);
  await cached(long.id, 322, second);
  const concurrent = await inspect();
  assert.equal(
    concurrent.entries.filter(({ key }) => key === parentEntry.key).length,
    1,
  );
  assert.equal(
    concurrent.bodies.filter(({ refCount }) => refCount < 1).length,
    0,
  );
  report.scenarios.tabs = {
    matchingManifests: 1,
    connections: [
      ...new Set(traces.slice(raceOffset).map(({ client }) => client)),
    ].length,
    invalidationDeliveredToOnlyOneSocket: true,
  };

  await open(short, 1);
  await replaceFirst("收到整理事件后的正文");
  announce(firstSocket, "lan/compaction", {
    threadId: nativeId(long.id),
    compaction: {
      id: "compact-proof",
      status: "completed",
      source: "automatic",
    },
  });
  const compact = await measure("整理事件后切回", 161);
  assert.equal(compact.calls, 4);
  await firstAnswer("收到整理事件后的正文");
  await cached(long.id, 322);
  report.scenarios.compaction = compact;

  await open(short, 1);
  await replaceFirst("收到轮次状态变化后的正文");
  const turn = {
    id: "fixture-turn-notification",
    status: "interrupted",
    items: [],
  };
  announce(firstSocket, "turn/started", {
    threadId: nativeId(long.id),
    turn: { ...turn, status: "inProgress" },
  });
  announce(firstSocket, "turn/completed", {
    threadId: nativeId(long.id),
    turn,
  });
  const settled = await measure("非当前对话的轮次中断后切回", 161);
  assert.equal(settled.calls, 4);
  await firstAnswer("收到轮次状态变化后的正文");
  await cached(long.id, 322);
  report.scenarios.settled = settled;

  await open(short, 1);
  const removedReply = long.rows.pop();
  await write(long);
  const removedItem = await measure("最近单条答复删除后回退", 161);
  assert.equal(removedItem.calls, 5);
  await cached(long.id, 321);
  assert.equal(
    await app.getByText("隔离答复 161", { exact: false }).count(),
    0,
  );
  await open(short, 1);
  const removedRows = [...long.rows.splice(-1), removedReply];
  await write(long);
  const removed = await measure("最近轮次删除后的边界回退", 160);
  assert.equal(removed.calls, 5);
  report.scenarios.itemDeletion = removedItem;
  await cached(long.id, 320);
  assert.equal(await app.getByText("隔离轮次 161", { exact: true }).count(), 0);
  long.rows.push(...removedRows);
  await write(long);
  await open(short, 1);
  oneProbe(await measure("恢复一轮", 161));
  await cached(long.id, 322);
  report.scenarios.tailDeletion = removed;

  await open(short, 1);
  console.log("PASS 双标签页、整理、轮次及删除失效正常");
  const firstBodyKey = (await cached(long.id, 322)).refs[1][2];
  await app.evaluate(
    async ({ database, key }) => {
      const db = await new Promise((resolve) => {
        const open = indexedDB.open(database);
        open.onsuccess = () => resolve(open.result);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction("bodies", "readwrite");
          tx.oncomplete = resolve;
          tx.onabort = reject;
          const store = tx.objectStore("bodies");
          const request = store.get(key);
          request.onsuccess = () => {
            const record = request.result;
            record.bytes[0] = 0;
            store.put(record);
          };
        });
      } finally {
        db.close();
      }
    },
    { database, key: firstBodyKey },
  );
  const corrupt = await measure("正文缓存损坏后切回", 161);
  assert.equal(corrupt.calls, 5);
  await firstAnswer("收到轮次状态变化后的正文");
  report.scenarios.corruption = corrupt;

  await open(short, 1);
  await app.evaluate(
    (database) =>
      new Promise((resolve, reject) => {
        const deletion = indexedDB.deleteDatabase(database);
        deletion.onsuccess = resolve;
        deletion.onerror = reject;
        deletion.onblocked = () => reject(new Error("数据库未释放旧连接"));
      }),
    database,
  );
  const cleared = await measure("清空 IndexedDB 后切回", 161);
  assert.equal(cleared.calls, 4);
  await cached(long.id, 322);
  report.scenarios.cleared = cleared;

  console.log("PASS 正文损坏和清空存储恢复正常");
  await switchComposerBackend(app, "Antigravity");
  await open(agyThread, 1);
  await app.getByText("另一后端的独立正文", { exact: true }).waitFor();
  assert.equal(await app.locator(".assistant-message").count(), 0);
  await switchComposerBackend(app, "Claude Code");
  await open(long, 161);
  await firstAnswer("收到轮次状态变化后的正文");
  const isolated = await inspect();
  assert(entryOf(isolated, long.id, "claude"));
  assert(entryOf(isolated, long.id, "agy"));
  report.scenarios.backendSwitch = {
    sameNativeId: true,
    distinctManifests: true,
  };

  console.log("PASS 后端切换及同 ID 隔离正常");
  const reconnectStart = traces.length;
  addTurn(long, 162);
  await write(long);
  firstSocket.close();
  await app.waitForFunction(
    async () => !(await import("/src/store.js")).get().connected,
  );
  await app.waitForFunction(
    (thread) => document.querySelectorAll(".user-message").length === thread,
    162,
  );
  await app.waitForFunction(() =>
    document.querySelector(".composer [role=textbox]"),
  );
  await firstAnswer("收到轮次状态变化后的正文");
  await app.waitForFunction(
    async () => (await import("/src/store.js")).get().connected,
  );
  await app.waitForFunction(
    async () =>
      (await import("/src/store.js")).get().threadAccess.status === "ready",
  );
  const reconnectFrames = traces
    .slice(reconnectStart)
    .filter((frame) => frame.method === "thread/items/list");
  assert.deepEqual(
    reconnectFrames.map(({ limit }) => limit),
    [12],
  );
  firstSocket = clients.at(-1);
  report.scenarios.reconnect = {
    limits: reconnectFrames.map(({ limit }) => limit),
  };
  await sessions.request("thread/delete", { threadId: long.id });
  announce(firstSocket, "thread/deleted", { threadId: nativeId(long.id) });
  await app
    .getByRole("button", { name: long.name, exact: false })
    .first()
    .waitFor({ state: "detached" });
  await assert.rejects(
    () => sessions.request("thread/read", { threadId: long.id }),
    /对话不存在/,
  );
  await open(short, 1);
  assert(!entryOf(await inspect(), long.id));
  assert(entryOf(await inspect(), long.id, "agy"));
  report.scenarios.threadDeletion = {
    removedClaudeManifest: true,
    retainedOtherBackend: true,
  };

  console.log("PASS 重连尾部校验和整条对话删除正常");
  const inaccessible = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  await inaccessible.addInitScript((cwd) => {
    localStorage.setItem("cx-backend", "claude");
    localStorage.setItem("cx-projects", JSON.stringify([cwd]));
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("Unavailable", "SecurityError");
      },
    });
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url, ...args) {
        if (args[0] === "vite-hmr")
          return Object.assign(new EventTarget(), {
            readyState: 1,
            send() {},
            close() {},
          });
        super(url.replace(/^wss:/, "ws:"), ...args);
      }
    };
  }, cwd);
  const blocked = await inaccessible.newPage();
  blocked.on("pageerror", (error) => errors.push(error.message));
  await visit(blocked);
  await open(short, 1, blocked);
  report.scenarios.indexedDbUnavailable = { historyRendered: true };
  await inaccessible.close();

  console.log("PASS IndexedDB 不可用时回退正常");
  report.scenarios.storage = await verifyHistoryStorage(
    browser,
    "http://127.0.0.1:" + server.address().port,
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(
    JSON.stringify(
      { ...report, baseline: report.baseline.map(({ frames, ...row }) => row) },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  for (const socket of sockets?.clients || []) socket.terminate();
  sockets?.close();
  await vite?.close();
  server?.close();
  sessions.close();
  await rm(root, { recursive: true, force: true });
}
