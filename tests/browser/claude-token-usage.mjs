import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { authenticationFixture } from "../helpers/auth.mjs";
import { messagesServer } from "../helpers/claude-messages-server.mjs";
import { formatTokenCount } from "../../client/src/domain/token-format.js";

const project = resolve(".");
const fromProject = (path) => import(pathToFileURL(join(project, path)));
const { createWebApplication } = await fromProject(
  "server/src/application.mjs",
);
const { createAuthentication } = await fromProject("server/src/auth.mjs");
const { readConfig } = await fromProject("server/src/config.mjs");
const { createBackendConfiguration } = await fromProject(
  "server/src/backends/configuration.mjs",
);
const { createProviders } = await fromProject(
  "server/src/backends/providers.mjs",
);
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));

const root = await mkdtemp(join(tmpdir(), "claudex-token-usage-"));
const output = resolve(".cache/claude-token-usage");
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

// 首轮写入缓存、次轮读写并存、末轮无写入，覆盖明细行分列与零值隐藏。
const rounds = [
  {
    input_tokens: 1,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 25456,
    output_tokens: 73,
  },
  {
    input_tokens: 1,
    cache_read_input_tokens: 25529,
    cache_creation_input_tokens: 331,
    output_tokens: 52,
  },
  {
    input_tokens: 1,
    cache_read_input_tokens: 26000,
    cache_creation_input_tokens: 0,
    output_tokens: 10,
  },
];
const answers = rounds.map(({ output: out }, index) => `用量核对 ${index + 1}`);
let phase = 0;
const model = await messagesServer(async () => ({
  content: [{ type: "text", text: answers[phase] }],
  usage: rounds[phase],
}));
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: root,
  DEFAULT_CWD: cwd,
  CODEX_HOME: join(root, "codex"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  HOST: "127.0.0.1",
  PORT: "0",
});
const settings = createBackendConfiguration(config);
for (const id of ["codex", "claude", "agy"])
  await settings.save({
    id,
    type: id,
    enabled: id === "claude",
    ...(id === "claude" && { proxy: { mode: "off" } }),
  });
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
const auth = await authenticationFixture(root);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { version: "4.2.3", displayVersion: "4.2.3" },
});

let context;
try {
  await app.start();
  const url = `https://127.0.0.1:${app.server.address().port}`;
  context = await chromium.launchPersistentContext(join(root, "browser"), {
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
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
  await context.addInitScript(() => {
    localStorage.setItem("cx-backend", JSON.stringify("claude"));
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(url);
  const composer = page.getByRole("textbox", { name: "消息", exact: true });
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  const screenshot = (name) =>
    page.screenshot({ path: join(output, name + ".png") });
  await composer.waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('select[aria-label="模型"] option')].some(
      (option) => option.textContent.includes("fixture-model"),
    ),
  );
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(`wss://${location.host}/rpc`);
        socket.onopen = () =>
          socket.send(
            JSON.stringify({
              id: 1,
              method: "thread/start",
              params: {
                backendId: "claude",
                providerId: "fixture",
                model: "fixture-model",
                delegationMode: true,
              },
            }),
          );
        socket.onerror = reject;
        socket.onmessage = ({ data }) => {
          const packet = JSON.parse(data);
          if (packet.id !== 1) return;
          socket.close();
          if (packet.error) reject(new Error(packet.error.message));
          else {
            localStorage.setItem("cx-current", packet.result.thread.id);
            resolve();
          }
        };
      }),
  );
  await page.reload();
  const answerNodes = page.locator(".message-column > .assistant-message");
  for (const [index, answer] of answers.entries()) {
    phase = index;
    await composer.fill(`核对第 ${index + 1} 轮用量`);
    await send.click();
    await answerNodes.getByText(answer, { exact: true }).waitFor();
  }

  const usageButton = page.getByRole("button", { name: "查看 Token 用量明细" });
  const usageDetails = page.getByRole("region", { name: "Token 用量明细" });
  const usageRows = () =>
    usageDetails
      .locator("dl > div")
      .evaluateAll((nodes) =>
        Object.fromEntries(
          nodes.map((node) => [
            node.querySelector("dt").textContent,
            node.querySelector("dd").textContent,
          ]),
        ),
      );
  await usageButton.click();
  const options = usageDetails.getByRole("option");
  await usageDetails.getByRole("combobox").click();
  assert.equal(await options.count(), 3);
  await page.keyboard.press("Escape");

  const expected = [
    {
      输入: "1",
      缓存创建: formatTokenCount(25456),
      缓存命中: formatTokenCount(0),
      输出: "73",
      本轮总量: formatTokenCount(25530),
    },
    {
      输入: "1",
      缓存创建: formatTokenCount(331),
      缓存命中: formatTokenCount(25529),
      输出: "52",
      本轮总量: formatTokenCount(25913),
    },
    {
      输入: "1",
      缓存命中: formatTokenCount(26000),
      输出: "10",
      本轮总量: formatTokenCount(26011),
    },
  ];
  for (const [index, round] of expected.entries()) {
    const label = `#${index + 1}`;
    await usageDetails.getByRole("combobox").click();
    await options.filter({ hasText: label }).click();
    const rows = await usageRows();
    for (const [name, value] of Object.entries(round))
      assert.equal(rows[name], value, `${label} ${name}`);
    assert.deepEqual(
      Object.keys(rows).filter(
        (key) => key !== "模型窗口上限" && !(key in round),
      ),
      [],
      `${label} 多余行`,
    );
    if (index === 2) assert.ok(!("缓存创建" in rows), "无写入时隐藏缓存创建");
    if (index === 0) await screenshot("round-1-split");
  }
  await screenshot("rounds");
  console.log(
    "PASS 真实 Claude SDK 配合隔离 Messages 服务核对三轮 Token 明细：缓存创建与命中分列，零值隐藏；CLI",
    execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(),
  );
} finally {
  await model.close();
  await context?.close();
  await app.close();
  await rm(root, { recursive: true, force: true });
}
