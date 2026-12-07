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
  process.env.AGY_COMPOSER_OUTPUT || ".cache/agy-w1/browser",
);
const root = await mkdtemp(join(tmpdir(), "claudex-agy-composer-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
const bin = join(root, "bin");
const profile = join(home, ".gemini", "antigravity-cli");
const skillDir = join(cwd, ".agents", "skills", "review-checklist");
const skillPath = join(skillDir, "SKILL.md");
const nativeInput = join(root, "acp-input.ndjson");
const nativeOutput = join(root, "acp-output.ndjson");
const skillMarker = "检查附件标题和结论中的术语是否一致。SKILL_FIXTURE_PROOF";
const skillText =
  "---\nname: review-checklist\ndescription: 核对交付文档的术语与结论\n---\n\n" +
  skillMarker;
const textMarker = "隔离附件正文\n第二行用于检查原文。FILE_FIXTURE_PROOF\n";
const binary = Buffer.from([0, 42, 45, 255]);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL3cAAAAASUVORK5CYII=",
  "base64",
);
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
await Promise.all(
  [output, bin, profile, skillDir].map((dir) =>
    mkdir(dir, { recursive: true }),
  ),
);
await writeFile(join(cwd, ".ignore"), "!/demo.js\n");
await writeFile(skillPath, skillText);
await writeFile(
  join(cwd, "demo.js"),
  'function reviewSummary() {\n  return "code location proof";\n}\n',
);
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
  gemini: [],
  layout: [],
  codeLookup: [],
  directory: [],
  errors: [],
};
let backgroundLaunched = false;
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
  let partsOut = [{ text: title ? "文档核对" : "已收到这轮核对要求。" }];
  if (!title && JSON.stringify(contents).includes("W1_BACKGROUND_RECONNECT")) {
    if (!backgroundLaunched) {
      backgroundLaunched = true;
      partsOut = [
        {
          functionCall: {
            name: "run_command",
            args: {
              CommandLine: "printf W1_START; sleep 3; printf W1_END",
              WaitMsBeforeAsync: 500,
              IsDaemon: true,
              toolSummary: "W1 background reconnect",
            },
          },
        },
      ];
    } else
      partsOut = [
        {
          text: JSON.stringify(parts).includes("finished with result")
            ? "W1_DAEMON_FINISHED"
            : "W1_DAEMON_PAUSED",
        },
      ];
  }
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
  const page = await context.newPage();
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.method === "error" || message.error)
        evidence.errors.push(message);
    });
  });
  page.setDefaultTimeout(20000);
  await page.goto(url);
  await page.getByRole("heading", { name: /今天想完成什么/ }).waitFor();
  const mode = page.getByRole("button", { name: "计划模式", exact: true });
  await mode.click();
  await mode.getAttribute("aria-pressed").then((v) => assert.equal(v, "true"));
  assert.equal(await page.getByRole("button", { name: /委派给/ }).count(), 0);
  const message = page.getByRole("textbox", { name: "消息", exact: true });
  await message.fill("请规划本次核对步骤");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("已收到这轮核对要求。", { exact: true }).waitFor();
  await page
    .getByRole("button", { name: "停止任务", exact: true })
    .waitFor({ state: "hidden" });
  const packets = (await readFile(nativeInput, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.ok(
    packets.some(
      (p) => p.method === "session/set_mode" && p.params.modeId === "plan",
    ),
  );
  assert.ok(!packets.some((p) => p.params?.delegateTo));
  await page.reload();
  await mode.waitFor();
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[title="计划模式"]')
        ?.getAttribute("aria-pressed") === "true",
  );
  const preferences = await context.newPage();
  await preferences.goto("chrome://settings/appearance");
  const zoom = preferences.locator("#zoomLevel");
  for (const width of [1400, 390])
    for (const colorScheme of ["light", "dark"])
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await page.setViewportSize({ width, height: 920 });
        await page.emulateMedia({ colorScheme });
        await zoom.selectOption(String(scale));
        await page.reload();
        await page.waitForFunction(
          () =>
            document
              .querySelector('button[title="计划模式"]')
              ?.getAttribute("aria-pressed") === "true",
        );
        await mode.scrollIntoViewIfNeeded();
        await page.waitForFunction(() =>
          [...document.querySelectorAll("button")].some(
            (e) =>
              e.title === "计划模式" && e.getBoundingClientRect().width > 12,
          ),
        );
        const box = await mode.boundingBox();
        assert.ok(box?.width > 12 && box.height > 12);
        const metrics = await page.evaluate(() => ({
          width: innerWidth,
          dpr: devicePixelRatio,
          overflow: document.documentElement.scrollWidth > innerWidth,
        }));
        assert.equal(metrics.overflow, false);
        evidence.layout.push({ width, colorScheme, scale, box, metrics });
        await page.screenshot({
          path: join(output, width + "-" + colorScheme + "-" + scale + ".png"),
          animations: "disabled",
        });
      }
  await zoom.selectOption("1");
  await page.reload();
  await page.getByRole("button", { name: "显示侧栏", exact: true }).click();
  await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
  assert.equal(
    await page
      .locator("#project-sidebar")
      .evaluate((e) => e.contains(document.activeElement)),
    false,
  );
  const workerBefore = await connectIpc(
    workerLocation(backend.stateDir).socket,
  );
  const beforeState = await workerBefore.call("state");
  workerBefore.close();
  await mode.click();
  await message.fill("W1_BACKGROUND_RECONNECT");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("W1_DAEMON_PAUSED", { exact: true }).waitFor();
  await page.reload();
  await page.getByText("W1_DAEMON_FINISHED", { exact: true }).waitFor();
  const workerAfter = await connectIpc(workerLocation(backend.stateDir).socket);
  const afterState = await workerAfter.call("state");
  workerAfter.close();
  assert.equal(beforeState.params.pid, afterState.params.pid);
  evidence.reconnect = {
    beforePid: beforeState.params.pid,
    afterPid: afterState.params.pid,
    nativeCompletionVisible: true,
  };
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({
      path: join(output, "reconnect-" + colorScheme + ".png"),
      animations: "disabled",
    });
  }
  assert.deepEqual(evidence.errors, []);
  evidence.passed = true;
  console.log(
    JSON.stringify({
      status: "passed",
      output,
      layouts: evidence.layout.length,
      realCli: true,
      realModel: false,
    }),
  );
} finally {
  if (context && !evidence.passed) {
    const page = context
      .pages()
      .find((page) => page.url().startsWith("https:"));
    await page?.screenshot({ path: join(output, "failure.png") });
  }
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
