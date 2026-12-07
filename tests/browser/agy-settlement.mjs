import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import {
  connectIpc,
  workerLocation,
} from "../../server/src/backends/agy/worker-ipc.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const agy =
  process.env.AGY_EXECUTABLE ||
  execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
const version = execFileSync(agy, ["--version"], { encoding: "utf8" }).trim();
const output = resolve(
  process.env.AGY_SETTLEMENT_OUTPUT || ".cache/agy-settlement/browser",
);
const root = await mkdtemp(join(tmpdir(), "claudex-agy-composer-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
const bin = join(root, "bin");
const profile = join(home, ".gemini", "antigravity-cli");
const nativeInput = join(root, "acp-input.ndjson");
const nativeOutput = join(root, "acp-output.ndjson");
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
await Promise.all(
  [output, bin, profile].map((dir) => mkdir(dir, { recursive: true })),
);
await mkdir(cwd, { recursive: true });
await writeFile(
  join(profile, "settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
await writeFile(
  join(bin, "agy"),
  `#!/bin/bash
set -o pipefail
if [ "$1" = acp ]; then
  tee -a ${quote(nativeInput)} | ${quote(agy)} "$@" --disable-telemetry | tee -a ${quote(nativeOutput)}
else
  exec ${quote(agy)} "$@" --disable-telemetry
fi
`,
  { mode: 0o700 },
);
await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
Object.assign(process.env, {
  PATH: bin + ":" + process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: root,
  GEMINI_API_KEY: "isolated-agy-composer",
});
delete process.env.DBUS_SESSION_BUS_ADDRESS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const evidence = {
  version,
  root,
  gemini: [],
  layout: [],
  errors: [],
};
const model = createServer(async (req, res) => {
  if (req.method === "GET") return res.end('{"models":[]}');
  const { contents, systemInstruction } = JSON.parse(
    Buffer.concat(await Array.fromAsync(req)),
  );
  const title = JSON.stringify(systemInstruction || "").includes(
    "conversation title generator",
  );
  const parts = contents.at(-1).parts;
  if (!title) evidence.gemini.push({ parts, contents });
  const partsOut = [
    {
      text: title
        ? JSON.stringify(contents).includes("离开会话")
          ? "离开会话后完成"
          : "其他会话"
        : "已收到这轮核对要求。",
    },
  ];
  if (!title) await delay(1800);
  const answer = JSON.stringify({
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: partsOut },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 120,
      candidatesTokenCount: 16,
      totalTokenCount: 136,
    },
  });
  if (req.url.includes("streamGenerateContent"))
    return res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end("data: " + answer + "\n\n");
  return res.writeHead(200, { "content-type": "application/json" }).end(answer);
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:" + model.address().port;
const config = readConfig({
  ...process.env,
  CLAUDEX_WEB_CONFIG_DIR: root,
  DEFAULT_CWD: cwd,
  HOST: "127.0.0.1",
  PORT: "0",
});
const settings = createBackendConfiguration(config);
for (const id of ["codex", "claude"])
  await settings.save({ id, type: id, enabled: false });
const backend = await settings.save({
  id: "agy",
  type: "agy",
  enabled: true,
  proxy: { mode: "off" },
});

const auth = await authenticationFixture(root);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { version: "4.3.3", displayVersion: "4.3.3" },
});
let context;
try {
  await app.start();
  const url = "https://127.0.0.1:" + app.server.address().port;
  context = await chromium.launchPersistentContext(join(root, "browser"), {
    headless: true,
    executablePath: process.env.CHROME_PATH,
    args: [
      "--no-sandbox",
      "--no-proxy-server",
      "--disable-gpu",
      "--ignore-certificate-errors",
    ],
    ignoreHTTPSErrors: true,
    permissions: ["notifications"],
    viewport: { width: 1400, height: 920 },
  });
  await context.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  evidence.events = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      const msg = JSON.parse(String(payload));
      if (msg.method === "turn/completed" || msg.method === "thread/archived")
        evidence.events.push(msg);
      if (msg.error || msg.method === "error") evidence.errors.push(msg);
    }),
  );
  await page.goto(url);
  await page.getByRole("heading", { name: /今天想完成什么/ }).waitFor();
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/notification-worker.js");
    await navigator.serviceWorker.ready;
  });
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => {
    self.notificationCalls = [];
    const show = self.registration.showNotification.bind(self.registration);
    self.registration.showNotification = async (title, options) => {
      self.notificationCalls.push({ title, options });
      await show(title, options);
    };
  });
  const message = page.getByRole("textbox", { name: "消息", exact: true });
  await message.fill("其他会话");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("已收到这轮核对要求。", { exact: true }).waitFor();
  await page
    .getByRole("button", { name: "停止任务", exact: true })
    .waitFor({ state: "hidden" });
  const other = page.url();
  const project = page
    .locator(".project-heading > button")
    .filter({ hasText: "workspace" })
    .first();
  if ((await project.getAttribute("aria-expanded")) === "false")
    await project.click();
  await page.getByRole("button", { name: /^新对话/ }).click();
  await message.fill("离开会话后完成");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByRole("button", { name: "停止任务", exact: true }).waitFor();
  await page.locator(".thread-row:not(.selected) .thread-link").first().click();
  await page.locator(".thread-completed-dot").first().waitFor();
  await page.waitForFunction(
    async () =>
      (
        await (
          await navigator.serviceWorker.getRegistration()
        ).getNotifications()
      ).length >= 2,
  );
  evidence.notifications = await page.evaluate(async () =>
    (
      await (await navigator.serviceWorker.getRegistration()).getNotifications()
    ).map((n) => ({ title: n.title, tag: n.tag, threadId: n.data.threadId })),
  );
  assert.equal(new Set(evidence.notifications.map((n) => n.threadId)).size, 2);
  evidence.notificationCalls = await worker.evaluate(
    () => self.notificationCalls,
  );
  evidence.returnToOther = {
    url: page.url(),
    other,
    unread: await page.locator(".thread-completed-dot").count(),
  };
  await page.mouse.move(650, 450);
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    await page.screenshot({
      animations: "disabled",
      path: join(output, "off-thread-" + colorScheme + "-1.png"),
    });
  }
  const completedRow = page
    .locator(".thread-row")
    .filter({ has: page.locator(".thread-completed-dot") })
    .first();
  await completedRow.locator(".thread-link").click();
  await page.getByText("已收到这轮核对要求。", { exact: true }).waitFor();
  await page.locator(".thread-completed-dot").waitFor({ state: "hidden" });
  await page.screenshot({
    animations: "disabled",
    path: join(output, "returned-read.png"),
  });
  await page
    .locator(".thread-row.selected")
    .getByRole("button", { name: /归档对话/ })
    .first()
    .click();
  await page.getByRole("button", { name: "查看归档对话", exact: true }).click();
  await page
    .getByRole("button", { name: /恢复对话/ })
    .first()
    .waitFor();
  await page.screenshot({
    animations: "disabled",
    path: join(output, "archived.png"),
  });
  evidence.archived = true;
  await page
    .getByRole("button", { name: "在当前目录新建对话", exact: true })
    .click();
  const preferences = await context.newPage();
  await preferences.goto("chrome://settings/appearance");
  const zoomControl = preferences.locator("#zoomLevel");
  for (const width of [1400, 390])
    for (const colorScheme of ["light", "dark"])
      for (const zoom of [0.8, 1, 1.25, 1.5, 2]) {
        await page.setViewportSize({ width, height: 920 });
        await page.emulateMedia({ colorScheme });
        await zoomControl.selectOption(String(zoom));
        await page.reload();
        await page
          .getByRole("button", { name: "在当前目录新建对话", exact: true })
          .waitFor();
        const metrics = await page.evaluate(() => ({
          dpr: devicePixelRatio,
          width: innerWidth,
          overflow: document.documentElement.scrollWidth > innerWidth,
        }));
        assert.equal(metrics.overflow, false);
        evidence.layout.push({ width, colorScheme, zoom, metrics });
        await page.screenshot({
          animations: "disabled",
          path: join(
            output,
            "layout-" + width + "-" + colorScheme + "-" + zoom + ".png",
          ),
        });
      }
  await zoomControl.selectOption("1");
  await page.reload();
  await page.getByRole("button", { name: "显示侧栏", exact: true }).click();
  await page
    .locator("#project-sidebar.mobile-open")
    .waitFor({ state: "visible" });
  await page.screenshot({
    animations: "disabled",
    path: join(output, "mobile-open.png"),
  });
  await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
  assert.equal(
    await page.evaluate(() =>
      document
        .querySelector("#project-sidebar")
        ?.contains(document.activeElement),
    ),
    false,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    animations: "disabled",
    path: join(output, "mobile.png"),
  });
  assert.deepEqual(evidence.errors, []);
  evidence.passed = true;
  console.log(
    JSON.stringify({
      passed: true,
      output,
      realCli: true,
      realModel: false,
      notifications: evidence.notifications.length,
    }),
  );
} finally {
  if (context && !evidence.passed)
    await context
      .pages()
      .find((p) => p.url().startsWith("https:"))
      ?.screenshot({ path: join(output, "failure.png") });
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await context?.close();
  await app.close();
  const peer = await connectIpc(workerLocation(backend.stateDir).socket).catch(
    () => null,
  );
  if (peer) {
    await peer.call("shutdown").catch(() => {});
    peer.close();
  }
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
}
