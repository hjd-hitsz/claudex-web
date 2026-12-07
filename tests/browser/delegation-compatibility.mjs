import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { delegationSnapshot } from "../../server/src/exchange/delegation-snapshot.mjs";
import { acceptDelegation } from "../../server/src/backends/delegation/delegation-store.mjs";
import { validateDelegationSettings } from "../../server/src/backends/delegation/settings.mjs";
import { defaultSecretaryRole } from "../../server/src/backends/agy/secretary-prompts.mjs";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import {
  openSettingsPage,
  switchComposerBackend,
} from "../helpers/settings-navigation.mjs";

const output = resolve(
  process.env.BROWSER_OUTPUT_DIR || ".cache/delegation-compat/browser",
);
await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "delegation-compat-browser-"));
const settings = validateDelegationSettings({
  delegates: {
    codex: { enabled: true, model: "gpt" },
    claude: { enabled: true, model: "sonnet" },
  },
});
const accepted = { tasks: {}, notices: {}, receipts: {} };
const operations = [];
const serve = createStaticHandler(resolve("client/dist"));
const server = createServer(async (request, response) => {
  if (serveDemoSession(request, response)) return;
  if (request.url === "/fixture/delegate") {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const params = JSON.parse(body);
      assert.equal(params.delegationMode, true);
      const source = params.threadId.startsWith("backend:claude:")
        ? "claude"
        : "codex";
      const target = source === "claude" ? "codex" : "claude";
      const receipt = acceptDelegation(accepted, {
        parent: {
          id: params.threadId,
          cwd: "/demo/project",
          sourceRuntime: "synthetic:" + source,
          sourceName: source,
        },
        turn: { id: "synthetic-turn" },
        target,
        input: {
          request: params.input[0].text,
          request_id: "browser-" + operations.length,
          scope: "implementation",
        },
        snapshot: settings.delegates[target],
      });
      operations.push({ source, target, params, receipt });
      await writeFile(
        join(output, "accepted.json"),
        JSON.stringify(accepted, null, 2),
      );
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(receipt));
    } catch (error) {
      response.writeHead(500).end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  serve(request, response, new URL(request.url, "http://fixture").pathname);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH,
  viewport: { width: 1440, height: 960 },
  headless: true,
  args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
});
const page = await context.newPage();
page.setDefaultTimeout(12000);
const metrics = [];
try {
  await page.addInitScript(backendFixture, {
    main: true,
    nativeDelegation: true,
    retainStorageOnReload: true,
    legacyDelegationSnapshot: true,
    delegationSettings: delegationSnapshot({ params: {} }, settings).params
      .delegationSettings,
    legacyConfiguredDelegation: true,
    delegationDefaultPrompt: defaultSecretaryRole,
    delegationReceiverUrl: "/fixture/delegate",
    claudeItems: [],
    markdown: "委派配置交接验收",
  });
  const url = "http://127.0.0.1:" + server.address().port;
  await page.goto(url);
  const composer = page.locator(".composer .ProseMirror");
  const toggle = page.locator('.composer button[aria-label="委派模式"]');
  const capture = (name) =>
    page.screenshot({
      path: join(output, name + ".png"),
      animations: "disabled",
    });
  await composer.waitFor();
  assert.equal(await toggle.isEnabled(), true);
  await capture("01-legacy-ready");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await openSettingsPage(page, "委派模式");
  for (const name of ["Codex 接收委派", "Claude Code 接收委派"]) {
    const receive = page.getByRole("checkbox", { name });
    assert.equal(await receive.isEnabled(), true);
    assert.equal(await receive.isChecked(), true);
  }
  await capture("01-legacy-settings-ready");
  await page.getByRole("button", { name: "关闭窗口", exact: true }).click();
  await toggle.and(page.locator(":enabled")).waitFor();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await toggle.and(page.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  await capture("02-handoff-ready");
  // A late legacy snapshot must retain the known settings and selected mode.
  await page.evaluate(() => backendSocket.setDelegationSettings(null, true));
  assert.equal(await toggle.isEnabled(), true);
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  await toggle
    .and(page.locator('[title="委派模式已开启 · Claude Code"]'))
    .waitFor();
  await composer.fill("请核对隔离工作区的委派设置。");
  await page.locator(".composer .send-button").click();
  await page.waitForFunction(
    () => window.fixtureDelegationReceipt?.status === "accepted",
  );
  assert.equal(operations.length, 1);
  assert.equal(operations[0].target, "claude");
  await capture("03-dispatch-accepted");
  await toggle.click();
  const disabled = structuredClone(settings);
  disabled.delegates.claude.enabled = false;
  await page.evaluate(
    (value) => backendSocket.setDelegationSettings(value),
    disabled,
  );
  await toggle
    .and(page.locator('[title="启用 Claude Code 的接收委派后可用"]'))
    .waitFor();
  assert.equal(await toggle.isDisabled(), true);
  await capture("04-receiving-disabled");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await openSettingsPage(page, "委派模式");
  await page
    .getByRole("textbox", { name: "默认提示词正文", exact: true })
    .waitFor();
  const receive = page.getByRole("checkbox", { name: "Claude Code 接收委派" });
  assert.equal(await receive.isChecked(), false);
  await capture("04-settings-receiving-disabled");
  await receive.check();
  await page.getByRole("button", { name: "保存委派设置", exact: true }).click();
  await page.getByText("委派设置已保存", { exact: true }).waitFor();
  await capture("04-settings-saved");
  await page.getByRole("button", { name: "关闭窗口", exact: true }).click();
  await toggle.and(page.locator(":enabled")).waitFor();
  await page.evaluate(() => backendSocket.setBackendReady("claude", false));
  await toggle.and(page.locator('[title="Claude Code 尚未连接"]')).waitFor();
  assert.equal(await toggle.isDisabled(), true);
  await capture("05-target-not-ready");
  await page.evaluate(() => backendSocket.setBackendReady("claude", true));
  await switchComposerBackend(page, "Claude Code");
  await toggle.and(page.locator('[title="委派模式已关闭 · Codex"]')).waitFor();
  assert.equal(await toggle.isEnabled(), true);
  await capture("06-reverse-target-ready");
  // Settings and composer are checked at actual browser zoom, in both themes.
  const zoomPage = await context.newPage();
  await zoomPage.goto("chrome://settings/appearance");
  const zoom = zoomPage.locator("#zoomLevel");
  await zoom.waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await zoom.selectOption(String(scale));
        await page.reload();
        await composer.waitFor();
        await page.evaluate(
          (value) => backendSocket.setDelegationSettings(value),
          settings,
        );
        await toggle.and(page.locator(":enabled")).waitFor();
        const collapse = page.getByRole("button", {
          name: "收起侧栏",
          exact: true,
        });
        if (await page.locator(".sidebar.mobile-open").count())
          await collapse.click();
        if (
          await page
            .getByRole("button", { name: "显示侧栏", exact: true })
            .isVisible()
        ) {
          await page
            .getByRole("button", { name: "显示侧栏", exact: true })
            .click();
          await collapse.click();
          assert.equal(
            await page
              .locator(".sidebar")
              .evaluate((node) => node.contains(document.activeElement)),
            false,
          );
          await page
            .getByRole("button", { name: "显示侧栏", exact: true })
            .click();
        }
        await page.getByRole("button", { name: "设置", exact: true }).click();
        await openSettingsPage(page, "委派模式");
        const form = page.getByRole("form", { name: "委派模式" });
        await form.waitFor();
        await form
          .getByRole("textbox", { name: "默认提示词正文", exact: true })
          .waitFor();
        assert.equal(
          await form
            .getByRole("checkbox", { name: "Codex 接收委派" })
            .isChecked(),
          true,
        );
        assert.equal(
          await form
            .getByRole("checkbox", { name: "Claude Code 接收委派" })
            .isChecked(),
          true,
        );
        const measured = await form.evaluate((node) => ({
          dpr: devicePixelRatio,
          width: innerWidth,
          scroll: node.scrollWidth,
          client: node.clientWidth,
          theme: getComputedStyle(document.documentElement).colorScheme,
        }));
        assert(Math.abs(measured.dpr - scale) < 0.02);
        assert(Math.abs(measured.width - width / scale) <= 1);
        assert(
          measured.scroll <= measured.client + 1,
          JSON.stringify(measured),
        );
        assert.equal(measured.theme, theme);
        metrics.push({ width, theme, scale, ...measured });
        await capture(`settings-${width}-${theme}-${scale}`);
        await page
          .getByRole("button", { name: "关闭窗口", exact: true })
          .click();
        if (await page.locator(".sidebar.mobile-open").count())
          await collapse.click();
        await toggle.waitFor();
        await capture(`composer-${width}-${theme}-${scale}`);
      }
    }
  }
  await zoom.selectOption("1");
  await writeFile(
    join(output, "report.json"),
    JSON.stringify(
      {
        legacySnapshot: "ready-from-top-level-config",
        handoffReady: true,
        lateLegacyRetained: true,
        accepted: operations,
        metrics,
        requests: await page.evaluate(() => fixtureRequests),
        build: JSON.parse(await readFile("build-info.json", "utf8")),
      },
      null,
      2,
    ),
  );
  console.log(
    "PASS: legacy handoff, explicit blocked reasons, bidirectional availability, synthetic dispatch accepted, 20 settings/composer theme/zoom cases",
  );
} finally {
  await context.close();
  await new Promise((done) => server.close(done));
  await rm(profile, { recursive: true, force: true });
}
