import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { readReferenceContext } from "../../shared/conversation-reference-context.mjs";
import { callConversationGateway } from "../../server/src/conversation-manager/gateway-client.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";
import { messagesServer } from "../helpers/claude-messages-server.mjs";
import { shutdownBrowserClaudeWorker } from "../helpers/claude-worker-cleanup.mjs";

const root = await mkdtemp(join(tmpdir(), "cx-cross-browser-"));
const output =
  process.env.CROSS_BACKEND_BROWSER_OUTPUT ||
  ".cache/cross-backend-conversations/browser";
await mkdir(output, { recursive: true });
const codex = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await once(codex, "listening");
const fixture = await messagesServer(() => [
  { type: "text", text: "已读取隔离会话" },
]);
const seed = {
  id: randomUUID(),
  name: "同名方案",
  cwd: root,
  status: { type: "idle" },
  createdAt: 1,
  updatedAt: 1,
};
const archived = {
  ...seed,
  id: randomUUID(),
  name: "同名方案归档",
  archived: true,
  path: "/archived_sessions/test.jsonl",
};
let hideSender = false;
let failHistory = false;
let archivedHistoryReads = 0;
const snapshotReads = [];
const native = {
  "thread/list": ({ archived: archivedOnly, searchTerm }) => ({
    data: (archivedOnly ? [archived] : [seed]).filter(
      ({ name }) => !searchTerm || name.includes(searchTerm),
    ),
    nextCursor: null,
  }),
  "thread/read": ({ threadId }) => ({
    thread: [seed, archived].find(
      ({ id }) => id === threadId && (!hideSender || id !== seed.id),
    ),
  }),
  "thread/resume": () => ({ thread: seed, model: "fixture", cwd: root }),
  "thread/loaded/list": () => ({ data: [], nextCursor: null }),
  "thread/backgroundTerminals/list": () => ({ data: [], nextCursor: null }),
  "thread/turns/list": ({ threadId, limit, cursor }) => {
    if (threadId === archived.id) {
      archivedHistoryReads++;
      return {
        data: [
          {
            id: "archive-turn",
            items: [{ type: "agentMessage", text: "已知归档地址的保存正文" }],
          },
        ],
        nextCursor: null,
      };
    }
    if (limit !== 5) return { data: [], nextCursor: null };
    snapshotReads.push(cursor || "latest");
    if (failHistory) throw new Error("隔离历史读取失败");
    return cursor
      ? {
          data: [
            {
              id: "early",
              items: [
                {
                  id: "early-user",
                  type: "userMessage",
                  content: [{ type: "text", text: "历史快照的用户问题" }],
                },
              ],
            },
          ],
          nextCursor: null,
        }
      : {
          data: [
            {
              id: "late",
              items: [
                { id: "reason", type: "reasoning", text: "隔离内部思考" },
                { id: "tool", type: "mcpToolCall", result: "隔离原始工具输出" },
                {
                  id: "answer",
                  type: "agentMessage",
                  text: "历史快照的助手答复",
                },
              ],
            },
          ],
          nextCursor: "older",
        };
  },
  "thread/items/list": () => ({ data: [], nextCursor: null }),
  "model/list": () => ({
    data: [
      {
        id: "fixture",
        model: "fixture",
        displayName: "Fixture",
        isDefault: true,
        supportedReasoningEfforts: [],
      },
    ],
  }),
  "config/read": () => ({ config: {} }),
  "skills/list": () => ({ data: [] }),
};
let endpoint;
codex.on("connection", (socket) =>
  socket.on("message", (chunk) => {
    const { id, method, params = {} } = JSON.parse(chunk);
    if (id === undefined) return;
    if (method === "thread/resume")
      endpoint = JSON.parse(
        params.config["mcp_servers.claudex_conversations"].env
          .CLAUDEX_CONVERSATION_ENDPOINT,
      );
    try {
      socket.send(
        JSON.stringify({ id, result: native[method]?.(params) || {} }),
      );
    } catch (error) {
      socket.send(
        JSON.stringify({ id, error: { code: -32000, message: error.message } }),
      );
    }
  }),
);
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: root,
  HOST: "127.0.0.1",
  PORT: "0",
  CODEX_HOME: join(root, "codex"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  DEFAULT_CWD: root,
  CODEX_APP_SERVER_URL: `ws://127.0.0.1:${codex.address().port}`,
});
await writeFile(
  config.backendsFile,
  JSON.stringify({
    version: 1,
    backends: [
      {
        id: "codex",
        type: "codex",
        enabled: true,
        dataDir: root,
        url: config.upstreamUrl,
      },
      {
        id: "claude",
        type: "claude",
        enabled: true,
        dataDir: join(root, "claude"),
        executable: process.env.CLAUDE_EXECUTABLE || "claude",
        args: [],
      },
    ],
    providers: [
      {
        id: "fixture",
        backendId: "claude",
        name: "隔离模型",
        baseUrl: fixture.url,
        apiKey: "isolated",
        models: ["fixture-model"],
      },
    ],
  }),
);
const auth = await authenticationFixture(root);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { version: "4.3.2", displayVersion: "4.3.2" },
});
await app.start();
const url = `https://127.0.0.1:${app.server.address().port}`;
const rpc = new WebSocket(url.replace("https:", "wss:") + "/rpc", {
  origin: url,
  headers: { cookie: auth.cookie },
  rejectUnauthorized: false,
});
await once(rpc, "open");
let number = 0;
const notifications = [];
rpc.on("message", (data) => notifications.push(JSON.parse(data)));
const call = (method, params = {}) => {
  const id = ++number;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rpc.off("message", receive);
      reject(new Error(method + " 超时"));
    }, 20000);
    function receive(data) {
      const packet = JSON.parse(data);
      if (packet.id !== id) return;
      rpc.off("message", receive);
      clearTimeout(timer);
      if (packet.error) reject(new Error(packet.error.message));
      else resolve(packet.result);
    }
    rpc.on("message", receive);
    rpc.send(JSON.stringify({ id, method, params }));
  });
};
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const context = await chromium.launchPersistentContext(join(root, "browser"), {
  executablePath: process.env.CHROME_PATH,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
  ignoreHTTPSErrors: true,
  viewport: { width: 1280, height: 900 },
});
const page = context.pages()[0];
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await context.addCookies([
  {
    name: "__Host-claudex-web-session",
    value: auth.cookie.split("=")[1],
    url,
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
  },
]);
const shot = (name) =>
  page.screenshot({
    path: join(output, name + ".png"),
    animations: "disabled",
  });
try {
  const make = async (name) => {
    const { thread } = await call("thread/start", {
      backendId: "claude",
      cwd: root,
      model: "fixture-model",
      providerId: "fixture",
    });
    await call("thread/name/set", { threadId: thread.id, name });
    return thread.id;
  };
  const current = await make("接收会话");
  await make("同名方案");
  await call("thread/resume", { threadId: seed.id });
  assert(endpoint);
  const address = (
    await call("lan/conversations/resolve", { address: current })
  ).threadId;
  const codexAddress = (
    await call("lan/conversations/resolve", { address: seed.id })
  ).threadId;
  const directory = await call("lan/conversations/directory", {
    query: "同名方案",
  });
  assert.equal(
    directory.data.filter(({ title }) => title === "同名方案").length,
    2,
  );
  assert(!directory.data.some(({ archived: value }) => value));
  assert(!directory.data.some(({ title }) => title === archived.name));
  const { threadId: archivedAddress } = await call(
    "lan/conversations/resolve",
    {
      address: archived.id,
    },
  );
  const archiveHistory = await callConversationGateway(endpoint, {
    name: "read_thread",
    threadId: seed.id,
    args: { threadId: archivedAddress },
  });
  assert.equal(archiveHistory.turns[0].items[0].text, "已知归档地址的保存正文");
  assert.equal(archivedHistoryReads, 1);
  await context.addInitScript(
    (threadId) => localStorage.setItem("cx-current", threadId),
    current,
  );
  await page.goto(url);
  const editor = page.locator(".markdown-composer .ProseMirror");
  const options = page.getByRole("listbox", { name: "引用建议" });
  const suggestion = (name) =>
    options.getByRole("option").filter({ hasText: name });
  await editor.waitFor();
  await page.getByRole("button", { name: "查看归档对话", exact: true }).click();
  await page
    .locator(".thread-link")
    .getByText(archived.name, { exact: true })
    .waitFor();
  await shot("00-sidebar-archive");
  await page.getByRole("button", { name: "查看最近对话", exact: true }).click();
  const mention = async () => {
    await editor.fill("");
    await editor.fill("@同名方案");
    await editor.press("End");
    await suggestion("Claude Code").waitFor();
    await suggestion("Codex").waitFor();
    assert.equal(await suggestion(archived.name).count(), 0);
    assert.equal(await suggestion("已归档").count(), 0);
  };
  await mention();
  await shot("01-directory-light");
  await editor.press("Escape");
  await page.evaluate(
    ({ threadId, target }) => {
      localStorage.setItem(
        "cx-draft-" + threadId,
        "保留这条草稿：[旧归档](<thread://" + target + ">)",
      );
    },
    { threadId: current, target: archived.id },
  );
  await page.reload();
  await editor.getByText("旧归档", { exact: true }).waitFor();
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  const previousCalls = fixture.requests.length;
  await send.click();
  await page
    .getByText(/会话引用「旧归档」读取失败：目标会话已归档，无法引用/)
    .first()
    .waitFor();
  assert.match(await editor.innerText(), /保留这条草稿：\s*旧归档/);
  assert.match(
    await page.evaluate(
      (id) => localStorage.getItem("cx-draft-" + id),
      current,
    ),
    new RegExp(archived.id),
  );
  assert.equal(await page.locator(".user-bubble").count(), 0);
  assert.equal(archivedHistoryReads, 1);
  assert.equal(fixture.requests.length, previousCalls);
  await shot("01a-archived-draft-rejected");
  await mention();
  await suggestion("Codex").click();
  failHistory = true;
  await send.click();
  await page
    .getByText(/会话引用「同名方案」读取失败：.*隔离历史读取失败/)
    .first()
    .waitFor();
  assert.match(await editor.innerText(), /同名方案/);
  assert.equal(await page.locator(".user-bubble").count(), 0);
  await shot("02a-reference-read-failed");
  failHistory = false;
  await send.click();
  const rendered = page
    .locator(".user-bubble")
    .getByText("同名方案", { exact: true });
  await rendered.waitFor();
  await page.getByText("已读取隔离会话", { exact: true }).first().waitFor();
  const nativeMessage = fixture.requests
    .flatMap(({ messages }) => messages)
    .find(
      ({ role, content }) =>
        role === "user" &&
        Array.isArray(content) &&
        content.some(({ text }) => readReferenceContext(text)),
    );
  assert(nativeMessage, "Claude 原生模型请求应收到服务端注入的快照");
  const snapshots = nativeMessage.content
    .map(({ text }) => readReferenceContext(text))
    .filter(Boolean);
  assert.deepEqual(snapshots, [
    [
      {
        threadId: codexAddress,
        name: "同名方案",
        aliases: [],
        body: "用户：历史快照的用户问题\n\n助手：历史快照的助手答复",
        truncated: false,
      },
    ],
  ]);
  assert.deepEqual(snapshotReads, ["latest", "latest", "older"]);
  assert.equal(await rendered.count(), 1);
  assert.equal(
    await page
      .locator(".user-bubble")
      .getByText(/历史快照|隔离内部思考|隔离原始工具输出/)
      .count(),
    0,
  );
  await shot("02-reference");
  await rendered.click();
  await page.waitForFunction(
    (id) => localStorage.getItem("cx-current") === id,
    seed.id,
  );
  await shot("02b-reference-opened");
  await page.reload();
  await rendered.waitFor();
  assert.equal(await rendered.count(), 1);
  assert.equal(
    await page
      .locator(".user-bubble")
      .getByText(/历史快照/)
      .count(),
    0,
  );
  await shot("02c-reference-reloaded");
  const persisted = await call("thread/turns/list", {
    threadId: current,
    limit: 10,
  });
  assert.match(JSON.stringify(persisted), new RegExp(codexAddress));
  seed.archived = true;
  await page
    .getByRole("button", { name: "编辑上一条消息", exact: true })
    .click();
  const edit = page.locator(".user-message-editor");
  await edit.getByRole("button", { name: "发送", exact: true }).click();
  await page
    .getByText(/会话引用「同名方案」读取失败：目标会话已归档，无法引用/)
    .waitFor();
  assert.match(await edit.locator(".ProseMirror").innerText(), /同名方案/);
  const afterEdit = await call("thread/turns/list", {
    threadId: current,
    limit: 10,
  });
  assert.deepEqual(
    afterEdit.data.map(({ id }) => id),
    persisted.data.map(({ id }) => id),
  );
  await shot("02d-archived-edit-rejected");
  await edit.getByRole("button", { name: "取消", exact: true }).click();
  seed.archived = false;
  const sent = await callConversationGateway(endpoint, {
    name: "thread_chat",
    threadId: seed.id,
    args: {
      action: "send",
      threadId: address,
      body: "跨后端来信，核对发送方跳转。",
      requestId: "browser-peer",
    },
  });
  assert.equal(sent.status, "accepted");
  const card = page.locator(".peer-message");
  await card.getByRole("button", { name: /展开正文/ }).click();
  const open = card.getByRole("button", { name: "打开发送方会话" });
  await open.waitFor();
  await shot("03-peer");
  hideSender = true;
  await open.click();
  await page.getByText("目标会话不可读取", { exact: false }).first().waitFor();
  await shot("04-unavailable");
  hideSender = false;
  await open.click();
  await page.waitForFunction(
    (id) => localStorage.getItem("cx-current") === id,
    seed.id,
  );
  await shot("05-opened-source");
  await page.evaluate((id) => localStorage.setItem("cx-current", id), current);
  await page.reload();
  const results = [];
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        (v) => (document.documentElement.dataset.theme = v),
        theme,
      );
      if (width === 390) {
        const openSidebar = page.getByRole("button", {
          name: "显示侧栏",
          exact: true,
        });
        const closeSidebar = page.getByRole("button", {
          name: "收起侧栏",
          exact: true,
        });
        if (await openSidebar.isVisible()) {
          await openSidebar.click();
          await closeSidebar.click();
          assert(await openSidebar.isVisible());
        }
      }
      for (const ratio of [0.8, 1, 1.25, 1.5, 2]) {
        await zoom.selectOption(String(ratio));
        await page.waitForFunction(
          (value) => Math.abs(devicePixelRatio - value) < 0.02,
          ratio,
        );
        await mention();
        results.push(
          await options.evaluate(
            (element, args) => ({
              ...args,
              dpr: devicePixelRatio,
              viewport: innerWidth,
              archivedOptions: [
                ...element.querySelectorAll('[role="option"]'),
              ].filter((option) => /归档/.test(option.textContent)).length,
              popupInViewport:
                element.getBoundingClientRect().left >= 0 &&
                element.getBoundingClientRect().right <= innerWidth + 1,
            }),
            { theme, width, ratio },
          ),
        );
        await shot(`layout-${theme}-${width}-${ratio}`);
        await editor.press("Escape");
      }
    }
  }
  await zoom.selectOption("1");
  await settings.close();
  assert(
    results.every(
      ({ popupInViewport, archivedOptions }) =>
        popupInViewport && archivedOptions === 0,
    ),
    JSON.stringify(results),
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(
      {
        nativeCalls: fixture.requests.length,
        snapshotReads,
        snapshotBlocksInNativeInput: snapshots.length,
        snapshotHiddenAfterReload: true,
        archivedDraftRejected: true,
        archivedEditRetained: true,
        archivedSidebarVisible: true,
        archivedHistoryReads,
        results,
        messageStatus: sent.status,
      },
      null,
      2,
    ),
  );
  console.log(
    "PASS 归档从 @ 候选排除，旧草稿和历史编辑提交明确拒绝并保留，侧栏和 read_thread 可读取归档。20 组主题、窗口与 Chromium 缩放通过。",
  );
} catch (error) {
  console.error(error);
  await shot("unexpected-failure");
  await writeFile(
    join(output, "failure.txt"),
    await page.locator("body").innerText(),
  );
  throw error;
} finally {
  await context.close();
  rpc.terminate();
  await app.close();
  await shutdownBrowserClaudeWorker(config).catch((error) =>
    console.error(error),
  );
  await fixture.close();
  for (const socket of codex.clients) socket.terminate();
  await new Promise((resolve) => codex.close(resolve));
  await rm(root, { recursive: true, force: true });
}
