import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, on } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { createProviders } from "../../server/src/backends/providers.mjs";
import { createClaudeWorkerAdapter } from "../../server/src/backends/claude/worker-client.mjs";
import { workerLocation } from "../../server/src/backends/claude/worker-location.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";
import { messagesServer } from "../helpers/claude-messages-server.mjs";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const output = resolve(
  process.env.HISTORY_SEND_OUTPUT || ".cache/history-cache-send",
);
const root = await mkdtemp(join(tmpdir(), "history-cache-send-"));
const cwd = join(root, "workspace");
const bin = join(root, "bin");
await Promise.all(
  [cwd, bin, output].map((dir) => mkdir(dir, { recursive: true })),
);
await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
Object.assign(process.env, {
  PATH: `${bin}:${process.env.PATH}`,
  XDG_RUNTIME_DIR: root,
});
delete process.env.DBUS_SESSION_BUS_ADDRESS;

const success = "通过网页发送的正常追加";
const answer = "这是原生 Claude 轮次写入的新答复。";
const rejected = "通过网页提交会失败的消息";
const stopped = "通过网页提交后停止的消息";
const stopEntered = Promise.withResolvers();
const releaseStop = Promise.withResolvers();
const model = await messagesServer(async (body) => {
  const prompt = JSON.stringify(body.messages.at(-1));
  if (prompt.includes(stopped)) {
    stopEntered.resolve();
    await releaseStop.promise;
  }
  return [{ type: "text", text: answer }];
});
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: root,
  DEFAULT_CWD: cwd,
  CODEX_HOME: join(root, "codex"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  HOST: "127.0.0.1",
  PORT: "0",
  STATIC_DIR: process.env.HISTORY_SEND_ASSETS || "client/dist",
});
const settings = createBackendConfiguration(config);
for (const id of ["codex", "claude", "agy"])
  await settings.save({
    id,
    type: id,
    enabled: id === "claude",
    ...(id === "claude" && { proxy: { mode: "off" } }),
  });
const backend = (await settings.read()).backends.find(
  ({ id }) => id === "claude",
);
await createProviders(settings).save({
  id: "fixture",
  backendId: "claude",
  name: "隔离模型",
  protocol: "messages_compatible",
  baseUrl: model.url,
  apiKey: "fixture-token",
  models: ["fixture-model"],
  modelCapabilities: {
    "fixture-model": { contextWindow: 100000, supportedEffortLevels: [] },
  },
});
const long = { id: randomUUID(), name: "网页发送前缀验证", count: 160 };
const short = { id: randomUUID(), name: "切换目标对话", count: 1 };
const project = join(
  backend.dataDir,
  "projects",
  cwd.replace(/[^a-zA-Z0-9]/g, "-"),
);
await Promise.all(
  [project, backend.stateDir].map((dir) => mkdir(dir, { recursive: true })),
);
async function seed({ id, count }) {
  const rows = [];
  for (let index = 1; index <= count; index++) {
    for (const type of ["user", "assistant"]) {
      const uuid = randomUUID();
      rows.push({
        type,
        uuid,
        parentUuid: rows.at(-1)?.uuid ?? null,
        sessionId: id,
        cwd,
        timestamp: new Date(1700000000000 + rows.length * 1000).toISOString(),
        message: {
          role: type,
          content:
            type === "user"
              ? "隔离轮次 " + index
              : [
                  {
                    type: "text",
                    text:
                      "隔离答复 " +
                      index +
                      "\n\n" +
                      "Isolated history payload for attribution of actual WebSocket bytes. ".repeat(
                        22,
                      ),
                  },
                ],
          ...(type === "assistant" && {
            id: "msg-" + uuid,
            stop_reason: "end_turn",
            type: "message",
            model: "fixture-model",
            usage: { input_tokens: 100, output_tokens: 20 },
          }),
        },
      });
    }
  }
  await writeFile(
    join(project, id + ".jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
}
await Promise.all([seed(long), seed(short)]);
await writeFile(
  join(backend.stateDir, "claudex-web-index.json"),
  JSON.stringify({
    sessions: Object.fromEntries(
      [long, short].map(({ id, name }) => [
        id,
        {
          id,
          name,
          cwd,
          initialized: true,
          providerId: "fixture",
          model: "fixture-model",
          createdAt: 1700000000,
          updatedAt: 1700000500,
          turns: {},
          queue: [],
        },
      ]),
    ),
  }),
);
const auth = await authenticationFixture(root);
const build = JSON.parse(await readFile("build-info.json", "utf8"));
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: build,
});
const threadId = "backend:claude:" + long.id;
let browser, context, first;
try {
  await app.start();
  const url = `https://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
  });
  context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
  });
  await context.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
      httpOnly: true,
    },
  ]);
  await context.addInitScript((cwd) => {
    localStorage.setItem("cx-backend", "claude");
    localStorage.setItem("cx-projects", JSON.stringify([cwd]));
    const Socket = WebSocket;
    window.WebSocket = class extends Socket {
      constructor(...parameters) {
        super(...parameters);
        if (this.url.endsWith("/rpc")) window.historyRpc = this;
      }
    };
  }, cwd);
  const sockets = [];
  const traces = [];
  const events = [];
  const packets = new EventEmitter();
  let restrict = false;
  let sendFailure;
  const faults = [];
  await context.routeWebSocket("**/rpc", (client) => {
    const index = sockets.push(client) - 1;
    const upstream = client.connectToServer();
    const pending = new Map();
    client.onMessage((bytes) => {
      const packet = JSON.parse(bytes.toString());
      const { method, id, params } = packet;
      if (params?.threadId === threadId && id !== undefined) {
        const history =
          method === "thread/items/list" ||
          (method === "thread/turns/list" && params.itemsView === "full");
        const stateQuery =
          method === "thread/turns/list" && params.itemsView === "summary";
        const trace = {
          index,
          method,
          limit: params.limit,
          history,
          stateQuery,
          requestBytes: Buffer.byteLength(bytes),
        };
        traces.push(trace);
        if (
          restrict &&
          history &&
          (params.limit !== 12 ||
            params.cursor ||
            method !== "thread/items/list")
        ) {
          trace.blocked = true;
          client.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "回归中已拦截完整分页" },
            }),
          );
          return;
        }
        pending.set(id, trace);
        if (
          method === "turn/start" &&
          params.input.some(({ text }) => text === rejected)
        ) {
          sendFailure = trace;
          packet.params.threadId = "backend:claude:" + randomUUID();
          return upstream.send(JSON.stringify(packet));
        }
      }
      upstream.send(bytes);
    });
    upstream.onMessage((bytes) => {
      const packet = JSON.parse(bytes.toString());
      const request = pending.get(packet.id);
      if (request) {
        pending.delete(packet.id);
        request.responseBytes = Buffer.byteLength(bytes);
        request.error = packet.error?.message;
        packets.emit("response", request);
      }
      if (packet.params?.threadId === threadId && packet.method) {
        events.push({ index, packet });
        packets.emit("event", { index, packet });
      }
      client.send(bytes);
    });
  });
  const open = async (page, thread, count) => {
    await page
      .getByRole("button", { name: thread.name, exact: false })
      .first()
      .click();
    await page.waitForFunction(
      (count) => document.querySelectorAll(".user-message").length === count,
      count,
    );
    await page.getByRole("button", { name: "发送消息", exact: true }).waitFor();
  };
  async function startPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => faults.push(error.message));
    await page.goto(url);
    return page;
  }
  async function event(index, method, status) {
    const matches = (entry) =>
      entry.index === index &&
      entry.packet.method === method &&
      (!status || entry.packet.params.turn.status === status);
    const cached = events.find(matches);
    if (cached) return cached.packet;
    for await (const [entry] of on(packets, "event", {
      signal: AbortSignal.timeout(20000),
    }))
      if (matches(entry)) return entry.packet;
  }
  async function manifest(page, count) {
    const result = await page.waitForFunction(
      async ({ native, count }) => {
        const request = (operation) =>
          new Promise((resolve, reject) => {
            operation.onsuccess = () => resolve(operation.result);
            operation.onerror = () => reject(operation.error);
          });
        const db = await request(indexedDB.open("claudex-web-history"));
        try {
          const entries = await request(
            db.transaction("entries").objectStore("entries").getAll(),
          );
          const manifest = entries.find(
            ({ key }) => JSON.parse(key)[1] === native,
          );
          return (
            (manifest?.refs.length ?? 0) === count && { refs: manifest?.refs }
          );
        } finally {
          db.close();
        }
      },
      { native: long.id, count },
    );
    return (await result.jsonValue()).refs;
  }
  const ask = async (text) => {
    await first.getByRole("textbox", { name: "消息", exact: true }).fill(text);
    await first.getByRole("button", { name: "发送消息", exact: true }).click();
  };
  function measure(from, index = 0) {
    const frames = traces
      .slice(from)
      .filter(
        (trace) => trace.index === index && (trace.history || trace.stateQuery),
      );
    const body = frames.filter(({ history }) => history);
    return {
      calls: body.length,
      requestBytes: body.reduce((sum, trace) => sum + trace.requestBytes, 0),
      responseBytes: body.reduce((sum, trace) => sum + trace.responseBytes, 0),
      frames,
    };
  }

  first = await startPage();
  const coldStart = traces.length;
  await open(first, long, 160);
  const cold = measure(coldStart);
  assert.equal(cold.calls, 4);
  const before = await manifest(first, 320);
  const other = await startPage();
  await open(other, long, 160);
  const sendStart = traces.length;
  await ask(success);
  const started = await event(0, "turn/started");
  const completed = await event(0, "turn/completed", "completed");
  assert.equal(completed.params.turn.id, started.params.turn.id);
  assert.equal(
    (await event(1, "turn/completed", "completed")).params.turn.id,
    completed.params.turn.id,
  );
  await first.getByText(answer, { exact: true }).waitFor();
  assert.equal(await first.getByText(answer, { exact: true }).count(), 1);
  assert.deepEqual(await manifest(first, 320), before);
  assert.equal(measure(sendStart).calls, 0, "结算通知不发起后台历史读取或写入");
  // 在真实通知之后，从两个页面各自的 RPC 接收入口重放乱序和重复通知。
  for (const page of [first, other]) {
    await page.evaluate(
      (packets) => {
        if (window.historyRpc.readyState !== WebSocket.OPEN)
          throw new Error("测试页面的 RPC 连接尚未打开");
        for (const packet of packets)
          window.historyRpc.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify(packet),
            }),
          );
      },
      [completed, started, completed, started],
    );
    await page.getByRole("button", { name: "发送消息", exact: true }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "停止任务", exact: true }).count(),
      0,
    );
  }

  await open(first, short, 1);
  restrict = true;
  const warmStart = traces.length;
  await open(first, long, 161);
  const after = await manifest(first, 322);
  assert.deepEqual(after.slice(0, before.length), before);
  assert(
    after
      .slice(before.length)
      .every(([, turnId]) => turnId === completed.params.turn.id),
  );
  assert.equal(await first.getByText(success, { exact: true }).count(), 1);
  assert.equal(await first.getByText(answer, { exact: true }).count(), 1);
  const warm = measure(warmStart);
  assert.deepEqual(
    warm.frames.filter(({ history }) => history).map(({ limit }) => limit),
    [12],
  );
  assert(!warm.frames.some(({ blocked }) => blocked));
  await first.screenshot({ path: join(output, "native-send-warm.png") });
  restrict = false;

  await ask(rejected);
  await first.getByText("对话不存在", { exact: false }).first().waitFor();
  assert.equal(
    await first
      .locator(".user-message")
      .getByText(rejected, { exact: true })
      .count(),
    0,
  );
  assert.deepEqual(await manifest(first, 322), after);
  assert(sendFailure?.error);
  await open(first, short, 1);
  restrict = true;
  const rejectedStart = traces.length;
  await open(first, long, 161);
  assert.deepEqual(
    measure(rejectedStart)
      .frames.filter(({ history }) => history)
      .map(({ limit }) => limit),
    [12],
  );
  assert.deepEqual(await manifest(first, 322), after);
  restrict = false;

  await ask(stopped);
  await Promise.race([
    stopEntered.promise,
    delay(15000, undefined, { ref: false }).then(() =>
      assert.fail("Claude 未收到准备中断的输入"),
    ),
  ]);
  const stop = first.getByRole("button", { name: "停止任务", exact: true });
  await stop.waitFor();
  assert.deepEqual(await manifest(first, 322), after);
  await stop.click();
  const interrupted = await event(0, "turn/completed", "interrupted");
  assert.notEqual(interrupted.params.turn.id, completed.params.turn.id);
  await manifest(first, 0);
  releaseStop.resolve();
  await open(first, short, 1);
  await open(first, long, 162);
  assert.deepEqual(await manifest(first, 322), after);
  assert.equal(await first.getByText(answer, { exact: true }).count(), 1);
  await first.screenshot({ path: join(output, "native-send-interrupted.png") });
  assert.deepEqual(faults, []);
  const evidence = {
    build,
    cold,
    warm,
    originalRefs: before.length,
    finalRefs: after.length,
    everyOldRefUnchanged: true,
    successItemCopies: 1,
    reorder: {
      originalCompletionOnTwoTabs: true,
      replayedLateStartsPerTab: 2,
      replayedCompletionsPerTab: 2,
    },
    failedSend: { rpcRejected: true, manifestUnchanged: true },
    interrupted: {
      hadExistingPrefixWhileRunning: true,
      oldManifestInvalidated: true,
      restoredPrefixBeforeInterruptedTurn: true,
    },
  };
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(JSON.stringify(evidence));
} catch (error) {
  await first
    ?.screenshot({ path: join(output, "failure.png") })
    .catch(() => {});
  throw error;
} finally {
  releaseStop.resolve();
  await browser?.close();
  await app.close();
  const socket = workerLocation(backend).socket;
  if (
    await access(socket).then(
      () => true,
      () => false,
    )
  ) {
    const worker = createClaudeWorkerAdapter({
      backend,
      config,
      send() {},
      broadcast() {},
    });
    try {
      await worker.connect();
      process.kill(worker.workerPid, "SIGTERM");
      const signal = AbortSignal.timeout(5000);
      while (
        await access(socket).then(
          () => true,
          () => false,
        )
      )
        await delay(25, undefined, { signal });
    } finally {
      worker.close();
    }
  }
  await model.close();
  await rm(root, { recursive: true, force: true });
}
