import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import {
  settingsBackend,
  openSettingsPage,
} from "../helpers/settings-navigation.mjs";

const output = resolve(".cache/direct-update/browser");
await mkdir(output, { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const profile = await mkdtemp(join(tmpdir(), "worker-update-browser-"));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH,
  headless: true,
  viewport: { width: 1440, height: 1000 },
  args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
});
const update = {
  phase: "protected",
  since: Date.now() - 60000,
  generation: 12,
  blockers: { activeTurns: 1, backgroundTasks: 1 },
  target: {
    generation: 12,
    revision: { hash: "e".repeat(64) },
    cli: { version: "1.5.25", realpath: "/isolated/antigravity/1.5.25/agy" },
  },
  actual: {
    pid: 12345,
    startedAt: Date.now() - 3600000,
    deployment: { generation: 11 },
    revision: { hash: "a".repeat(64) },
    cli: { version: "1.5.24" },
    acp: [{ version: "1.5.24" }],
  },
};
const metrics = [],
  errors = [];
try {
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(backendFixture, {
    markdown: "更新保留当前任务与草稿",
    claudeItems: [],
    nativeDelegation: true,
    backendSettings: { agy: { enabled: true, ready: true, update } },
    deployment: {
      components: {
        exchange: {
          phase: "protected",
          generation: 12,
          reason: "现有执行保持运行，控制服务已更新",
        },
      },
    },
  });
  await page.addInitScript(() =>
    localStorage.setItem(
      "cx-theme",
      JSON.stringify(
        new URL(location.href).searchParams.get("theme") || "light",
      ),
    ),
  );
  await page.route("https://fixture.invalid/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const response = {
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
        return this;
      },
      end(body) {
        this.body = body;
      },
    };
    if (serveDemoSession({ url: path }, response))
      return route.fulfill({
        status: response.status,
        headers: response.headers,
        body: response.body,
      });
    try {
      await route.fulfill({
        body: await readFile(
          join("client/dist", path === "/" ? "index.html" : path),
        ),
        contentType:
          {
            ".js": "text/javascript",
            ".css": "text/css",
            ".woff2": "font/woff2",
          }[extname(path)] || "text/html",
      });
    } catch {
      await route.fulfill({ status: 404 });
    }
  });
  async function open(theme) {
    await page.goto("https://fixture.invalid/?theme=" + theme);
    await page.locator(".composer .ProseMirror").waitFor();
    const settings = page.getByRole("button", { name: "设置", exact: true });
    if (!(await settings.isVisible()))
      await page.getByRole("button", { name: "显示侧栏", exact: true }).click();
    await settings.click();
    await openSettingsPage(page, "后端");
    await settingsBackend(page, "Antigravity").click();
    await page.locator('[data-backend="agy"] .worker-update summary').click();
  }
  await open("light");
  const card = page.locator('[data-backend="agy"] .worker-update');
  assert.match(await card.innerText(), /现有执行已保护/);
  for (const [phase, text] of [
    ["updating", "更新中"],
    ["failed", "更新失败"],
    ["synced", "已同步"],
    ["protected", "现有执行已保护"],
  ]) {
    await page.evaluate(
      ({ update, phase }) =>
        window.backendSocket.setBackendUpdate("agy", {
          ...update,
          phase,
          ...(phase === "synced"
            ? {
                actual: {
                  ...update.actual,
                  deployment: { generation: update.generation },
                  revision: update.target.revision,
                  cli: update.target.cli,
                  acp: [{ version: update.target.cli.version }],
                },
              }
            : {}),
          ...(phase === "failed"
            ? { error: "目标 CLI 初始化失败", failedAt: Date.now() }
            : {}),
        }),
      { update, phase },
    );
    await card.getByText(new RegExp(text)).waitFor();
    if (phase === "failed") {
      assert(!(await card.innerText()).includes("Invalid Date"));
      await card.getByRole("button", { name: "重试", exact: true }).click();
      await card.getByRole("button", { name: "重试", exact: true }).waitFor();
      assert.ok(
        await page.evaluate(() =>
          fixtureRequests.some((r) => r.method === "lan/updates/retry"),
        ),
      );
    }
    await page.screenshot({ path: join(output, `state-${phase}.png`) });
  }
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  await zoom.waitFor();
  for (const theme of ["light", "dark"])
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await zoom.selectOption(String(scale));
        await page.emulateMedia({ colorScheme: theme });
        await open(theme);
        const m = await page.locator(".settings-body").evaluate((el) => ({
          width: innerWidth,
          dpr: devicePixelRatio,
          scroll: el.scrollWidth,
          client: el.clientWidth,
          focused: document.activeElement?.tagName,
        }));
        assert.ok(Math.abs(m.dpr - scale) < 0.02);
        assert.ok(Math.abs(m.width - width / scale) <= 1);
        assert.ok(m.scroll <= m.client + 1, JSON.stringify(m));
        metrics.push({ theme, width, scale, ...m });
        await page.screenshot({
          path: join(output, `${theme}-${width}-${scale}.png`),
        });
      }
    }
  await zoom.selectOption("1");
  assert.equal(await zoom.inputValue(), "1");
  await page.setViewportSize({ width: 390, height: 1000 });
  await open("light");
  await page.getByRole("button", { name: "关闭窗口", exact: true }).click();
  const closeSidebar = page.getByRole("button", {
    name: "收起侧栏",
    exact: true,
  });
  if (await closeSidebar.isVisible()) await closeSidebar.click();
  await page.getByRole("button", { name: "显示侧栏", exact: true }).click();
  await page.screenshot({ path: join(output, "mobile-sidebar-open.png") });
  await closeSidebar.focus();
  await closeSidebar.click();
  assert.equal(
    await page.evaluate(() =>
      Boolean(document.activeElement?.closest(".sidebar")),
    ),
    false,
  );
  await page.screenshot({ path: join(output, "mobile-sidebar-closed.png") });
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "report.json"),
    JSON.stringify(
      {
        metrics,
        errors,
        build: JSON.parse(await readFile("build-info.json", "utf8")),
      },
      null,
      2,
    ),
  );
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
