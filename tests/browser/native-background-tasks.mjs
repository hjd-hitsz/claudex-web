import { captureBackgroundTime } from "../helpers/background-time-evidence.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { readConfig } from "../../server/src/config.mjs";
import {
  connectIpc,
  workerLocation,
} from "../../server/src/backends/agy/worker-ipc.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";
import { messagesServer } from "../helpers/claude-messages-server.mjs";
import { shutdownBrowserClaudeWorker } from "../helpers/claude-worker-cleanup.mjs";
import { stopExchangeFixture } from "../helpers/exchange-fixture.mjs";

const timingMode = process.env.NATIVE_BACKGROUND_TIMING === "1";
const output = resolve(
  process.env.NATIVE_BACKGROUND_OUTPUT || ".cache/w2/native-browser",
);
const root = await mkdtemp("/tmp/cx-w2-");
const home = join(root, "home"),
  cwd = join(root, "workspace"),
  bin = join(root, "bin");
const agy = execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
const claude = execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
const evidence = {
  versions: {
    agy: execFileSync(agy, ["--version"], { encoding: "utf8" }).trim(),
    claude: execFileSync(claude, ["--version"], { encoding: "utf8" }).trim(),
  },
  realCli: true,
  realModel: false,
  native: [],
  rpc: [],
  layouts: [],
};
await Promise.all(
  [bin, cwd, join(home, ".gemini/antigravity-cli")].map((p) =>
    mkdir(p, { recursive: true }),
  ),
);
await writeFile(
  join(home, ".gemini/antigravity-cli/settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
Object.assign(process.env, {
  HOME: home,
  PATH: bin + ":" + process.env.PATH,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: root,
  GEMINI_API_KEY: "isolated-placeholder",
});
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
const launched = new Set();
const gemini = createServer(async (req, res) => {
  try {
    const raw = Buffer.concat(await Array.fromAsync(req)).toString();
    const body = raw ? JSON.parse(raw) : {};
    const title = JSON.stringify(body.systemInstruction || "").includes(
      "conversation title generator",
    );
    const child = JSON.stringify(body.systemInstruction || "").includes(
      "subagent_reminder",
    );
    const text = JSON.stringify(body.contents || []);
    const scenario = text.includes("W2_AGY_CHILD") ? "child" : "command";
    let parts = [{ text: title ? "后台任务验收" : "AGY_READY" }];
    if (child) {
      await delay(4500);
      parts = [{ text: "AGY_CHILD_DONE" }];
    } else if (
      !title &&
      /generatecontent/i.test(req.url) &&
      !launched.has(scenario)
    ) {
      launched.add(scenario);
      parts = [
        {
          functionCall:
            scenario === "child"
              ? {
                  name: "invoke_subagent",
                  args: {
                    TypeName: "self",
                    Role: "AGY 子代理结果核对",
                    Prompt: "W2_CHILD_REPORT",
                    Workspace: "inherit",
                  },
                }
              : {
                  name: "run_command",
                  args: {
                    CommandLine:
                      "printf 'AGY_BEGIN\\n'; node -e \"process.stdout.write('AGY_LINE\\\\n'.repeat(2400))\"; sleep 12; printf 'AGY_DONE\\n'".replace(
                        "sleep 12",
                        timingMode ? "sleep 82" : "sleep 12",
                      ),
                    WaitMsBeforeAsync: 500,
                    IsDaemon: true,
                    toolSummary: "AGY 原生后台输出核对",
                  },
                },
        },
      ];
    }
    evidence.native.push({ backend: "agy", title, child, scenario, parts });
    const result = {
      candidates: [
        { index: 0, content: { role: "model", parts }, finishReason: "STOP" },
      ],
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 10,
        totalTokenCount: 110,
      },
    };
    if (/streamGenerateContent/i.test(req.url))
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end("data: " + JSON.stringify(result) + "\n\n");
    else
      res.end(
        JSON.stringify(
          /generatecontent/i.test(req.url)
            ? result
            : { models: [], totalTokens: 100 },
        ),
      );
  } catch (e) {
    res.writeHead(500).end(e.message);
  }
});
gemini.listen(0, "127.0.0.1");
await once(gemini, "listening");
process.env.GOOGLE_GEMINI_BASE_URL =
  "http://127.0.0.1:" + gemini.address().port;
let claudeLaunched = false;
const messages = await messagesServer(async (body) => {
  const text = JSON.stringify(body.messages || []);
  const child =
    body.messages?.[0]?.role === "user" &&
    JSON.stringify(body.messages[0]).includes("W2_CLAUDE_CHILD_REPORT");
  if (child) {
    await delay(5000);
    return [{ type: "text", text: "CLAUDE_CHILD_DONE" }];
  }
  if (
    !claudeLaunched &&
    text.includes("W2_CLAUDE_START") &&
    body.tools?.some((t) => t.name === "Bash")
  ) {
    claudeLaunched = true;
    return [
      {
        type: "tool_use",
        id: "w2-bash-complete",
        name: "Bash",
        input: {
          description: "Claude 原生后台结果核对",
          command:
            "printf 'CLAUDE_BEGIN\\n'; sleep 10; printf 'CLAUDE_DONE\\n'".replace(
              "sleep 10",
              timingMode ? "sleep 82" : "sleep 10",
            ),
          run_in_background: true,
        },
      },
      {
        type: "tool_use",
        id: "w2-bash-stop",
        name: "Bash",
        input: {
          description: "Claude 单项停止隔离核对",
          command: "printf 'CLAUDE_STOP_READY\\n'; sleep 90".replace(
            "sleep 90",
            timingMode ? "sleep 180" : "sleep 90",
          ),
          run_in_background: true,
        },
      },
      {
        type: "tool_use",
        id: "w2-agent",
        name: "Agent",
        input: {
          description: "Claude 子代理结果核对",
          subagent_type: "general-purpose",
          prompt: "W2_CLAUDE_CHILD_REPORT: reply with proof",
          run_in_background: true,
        },
      },
    ];
  }
  return [{ type: "text", text: "CLAUDE_READY" }];
});
const config = readConfig({
  ...process.env,
  CLAUDEX_WEB_CONFIG_DIR: join(root, "web"),
  DEFAULT_CWD: cwd,
  HOST: "127.0.0.1",
  PORT: "0",
});
const settings = createBackendConfiguration(config);
await settings.save({ id: "codex", type: "codex", enabled: false });
await settings.save({
  id: "claude",
  type: "claude",
  enabled: true,
  executable: claude,
  proxy: { mode: "off" },
});
const agyBackend = await settings.save({
  id: "agy",
  type: "agy",
  enabled: true,
  executable: agy,
  proxy: { mode: "off" },
});
const stored = JSON.parse(await readFile(config.backendsFile, "utf8"));
stored.providers = [
  {
    id: "fixture",
    backendId: "claude",
    name: "本地确定性端点",
    protocol: "messages_compatible",
    baseUrl: messages.url,
    apiKey: "isolated-placeholder",
    models: ["fixture-model"],
    modelCapabilities: { "fixture-model": { supportedEffortLevels: [] } },
  },
];
await writeFile(config.backendsFile, JSON.stringify(stored));
const auth = await authenticationFixture(config.configDir);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { version: "4.3.3", displayVersion: "4.3.3" },
});
let context, page;
try {
  await app.start();
  const url = "https://127.0.0.1:" + app.server.address().port;
  const { chromium } = await import(
    pathToFileURL(process.env.PLAYWRIGHT_MODULE)
  );
  context = await chromium.launchPersistentContext(join(root, "browser"), {
    headless: true,
    executablePath: process.env.CHROME_PATH,
    args: ["--disable-gpu", "--no-sandbox", "--no-proxy-server"],
    ignoreHTTPSErrors: true,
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
  page = await context.newPage();
  page.setDefaultTimeout(25000);
  page.on("pageerror", (e) => (evidence.errors ??= []).push(e.message));
  page.on("websocket", (s) =>
    s.on("framereceived", ({ payload }) => {
      try {
        const m = JSON.parse(payload);
        if (m.result?.tasks || m.result?.logIdentity) evidence.rpc.push(m);
      } catch {}
    }),
  );
  await page.goto(url);
  const button = (name) =>
    page.getByRole("button", { name, exact: typeof name === "string" });
  const region = page.getByRole("region", { name: "后台终端", exact: true });
  const log = page.getByRole("region", { name: "后台终端输出", exact: true });
  const capture = (name) =>
    page.screenshot({
      path: join(output, name + ".png"),
      animations: "disabled",
    });
  async function overview() {
    if (await button("返回概览").isVisible()) await button("返回概览").click();
    if (await button("展开对话详情").isVisible())
      await button("展开对话详情").click();
    await page.getByRole("navigation", { name: "工作区工具" }).waitFor();
  }
  async function backend(id) {
    await page.evaluate((id) => {
      localStorage.removeItem("cx-current");
      localStorage.setItem("cx-backend", JSON.stringify(id));
      localStorage.setItem("cx-provider-claude", JSON.stringify("fixture"));
    }, id);
    await page.reload();
    await page.getByRole("textbox", { name: "消息", exact: true }).waitFor();
  }
  async function send(text) {
    await page.getByRole("textbox", { name: "消息", exact: true }).fill(text);
    await button("发送消息").click();
  }
  async function inspectTime(backend, title) {
    const latest = () =>
      [...evidence.rpc]
        .reverse()
        .flatMap((m) => m.result?.tasks || [])
        .find((task) => task.title === title);
    const task = latest();
    assert.ok(task, title);
    await captureBackgroundTime({
      page,
      task,
      backend,
      output,
      evidence,
      checkRunning: async () => latest()?.status === "running",
    });
  }
  async function inspectLayouts(backendId, expectedRows) {
    const settingsPage = await context.newPage();
    await settingsPage.goto("chrome://settings/appearance");
    const zoom = settingsPage.locator("#zoomLevel");
    for (const width of [1400, 390])
      for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: 920 });
        await page.emulateMedia({ colorScheme: theme });
        for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
          await zoom.selectOption(String(scale));
          await page.waitForFunction(
            (scale) => Math.abs(devicePixelRatio - scale) < 0.02,
            scale,
          );
          await overview();
          const geometry = await page.evaluate(() => ({
            dpr: devicePixelRatio,
            width: innerWidth,
            scroll: document.documentElement.scrollWidth,
            rows: [...document.querySelectorAll(".background-task-row")].map(
              (row) => {
                const title = row.querySelector("strong"),
                  icon = row.querySelector("svg"),
                  r = title.getBoundingClientRect(),
                  i = icon.getBoundingClientRect();
                return {
                  title: title.textContent,
                  nowrap: getComputedStyle(title).whiteSpace,
                  iconOffset: i.y + i.height / 2 - r.y - r.height / 2,
                };
              },
            ),
          }));
          assert.ok(
            geometry.scroll <= geometry.width + 1,
            JSON.stringify(geometry),
          );
          assert.equal(geometry.rows.length, expectedRows);
          assert.ok(
            geometry.rows.every(
              (r) => r.nowrap === "nowrap" && Math.abs(r.iconOffset) < 2,
            ),
          );
          evidence.layouts.push({
            backend: backendId,
            width,
            theme,
            scale,
            ...geometry,
          });
          await capture(`${backendId}-list-${width}-${theme}-${scale}`);
        }
        await zoom.selectOption("1");
      }
    await settingsPage.close();
    await page.setViewportSize({ width: 1400, height: 920 });
    await page.emulateMedia({ colorScheme: "light" });
  }
  await backend("agy");
  await send("W2_AGY_START");
  await overview();
  const agyRow = region
    .locator(".background-task-select")
    .filter({ hasText: "AGY 原生后台输出核对" });
  await agyRow.waitFor();
  if (timingMode) await inspectTime("agy", "AGY 原生后台输出核对");
  await agyRow.click();
  await log
    .locator("pre")
    .filter({ hasText: /AGY_LINE/ })
    .waitFor();
  await log
    .getByText("此原生任务仅有整轮取消（ACP session/cancel），无法单独停止", {
      exact: true,
    })
    .waitFor();
  assert.equal(
    await log.getByRole("button", { name: "停止", exact: true }).isDisabled(),
    true,
  );
  await capture("agy-running-light");
  await overview();
  const agyTitle = await page
    .locator(".thread-row.selected .thread-title")
    .innerText();
  await page
    .locator(".primary-nav")
    .getByRole("button", { name: /新对话/ })
    .click();
  await page
    .locator(".thread-row .thread-link")
    .filter({ has: page.getByText(agyTitle, { exact: true }) })
    .first()
    .click();
  await page.getByText("W2_AGY_START", { exact: true }).waitFor();
  await page.reload();
  await overview();
  await page
    .locator(".background-completion-receipt .delivery-summary")
    .filter({ hasText: "AGY 原生后台输出核对" })
    .click();
  await log.getByText("已完成", { exact: true }).waitFor();
  await log
    .locator("pre")
    .filter({ hasText: /AGY_DONE/ })
    .waitFor();
  await capture("agy-completed-return");
  for (
    let i = 0;
    i < 5 &&
    (await log
      .getByRole("button", { name: "查看更早输出", exact: true })
      .isVisible());
    i++
  ) {
    await log
      .getByRole("button", { name: "查看更早输出", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll("button")].some(
          (b) => b.textContent === "正在读取…",
        ),
    );
  }
  assert.match(await log.locator("pre").innerText(), /AGY_BEGIN/);
  await capture("agy-log-pagination");
  await overview();
  await send("W2_AGY_CHILD");
  await region
    .locator(".background-task-select")
    .filter({ hasText: "AGY 子代理结果核对" })
    .waitFor();
  await page
    .locator(".background-completion-receipt .delivery-summary")
    .filter({ hasText: "AGY 子代理结果核对" })
    .click();
  await log
    .locator("pre")
    .filter({ hasText: /AGY_CHILD_DONE/ })
    .waitFor();
  await capture("agy-subagent-result");
  await overview();
  await inspectLayouts("agy", 0);
  await backend("claude");
  await send("W2_CLAUDE_START");
  await overview();
  const stop = region.getByRole("button", {
    name: "停止 Claude 单项停止隔离核对",
    exact: true,
  });
  await stop.waitFor();
  if (timingMode) await inspectTime("claude", "Claude 原生后台结果核对");
  assert.equal(await stop.isEnabled(), true);
  await region
    .locator(".background-task-select")
    .filter({ hasText: "Claude 原生后台结果核对" })
    .click();
  await log
    .locator("pre")
    .filter({ hasText: /CLAUDE_BEGIN/ })
    .waitFor();
  await capture("claude-running-light");
  await overview();
  const claudeTitle = await page
    .locator(".thread-row.selected .thread-title")
    .innerText();
  await page
    .locator(".primary-nav")
    .getByRole("button", { name: /新对话/ })
    .click();
  await page
    .locator(".thread-row .thread-link")
    .filter({ has: page.getByText(claudeTitle, { exact: true }) })
    .first()
    .click();
  await page.getByText("W2_CLAUDE_START", { exact: true }).waitFor();
  await page.reload();
  await overview();
  await page
    .locator(".background-completion-receipt .delivery-summary")
    .filter({ hasText: "Claude 原生后台结果核对" })
    .click();
  await log.getByText("已完成", { exact: true }).waitFor();
  await log
    .locator("pre")
    .filter({ hasText: /CLAUDE_DONE/ })
    .waitFor();
  await capture("claude-completed-return");
  await overview();
  await stop.click();
  await stop.waitFor({ state: "hidden" });
  await page
    .locator(".background-completion-receipt .delivery-summary")
    .filter({ hasText: "Claude 单项停止隔离核对" })
    .getByText("已停止", { exact: true })
    .waitFor();
  await page
    .locator(".background-completion-receipt .delivery-summary")
    .filter({ hasText: "Claude 子代理结果核对" })
    .click();
  await log
    .locator("pre")
    .filter({ hasText: /CLAUDE_CHILD_DONE/ })
    .waitFor();
  await capture("claude-subagent-result");
  await overview();
  await inspectLayouts("claude", 0);
  await page.setViewportSize({ width: 390, height: 920 });
  await button("显示侧栏").waitFor();
  {
    await button("显示侧栏").click();
    await button("收起侧栏").click();
    assert.ok(
      await page.evaluate(() => !document.activeElement?.closest(".sidebar")),
    );
  }
  assert.deepEqual(evidence.errors || [], []);
  evidence.passed = true;
  console.log(
    JSON.stringify({
      passed: true,
      output,
      layouts: evidence.layouts.length,
      versions: evidence.versions,
      realCli: true,
      realModel: false,
    }),
  );
} catch (e) {
  evidence.failure = e.stack;
  await page?.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  throw e;
} finally {
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify({ ...evidence, claudeRequests: messages.requests }, null, 2),
  );
  await context?.close();
  await app.close();
  await stopExchangeFixture(config.configDir);
  const peer = await connectIpc(
    workerLocation(agyBackend.stateDir).socket,
  ).catch(() => null);
  if (peer) {
    await peer.call("shutdown").catch(() => {});
    peer.close();
  }
  await shutdownBrowserClaudeWorker(config).catch((e) =>
    console.error("fixture cleanup", e.message),
  );
  gemini.closeAllConnections();
  await new Promise((r) => gemini.close(r));
  await messages.close();
}
