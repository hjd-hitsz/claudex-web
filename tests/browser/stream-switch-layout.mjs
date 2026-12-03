import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamSwitchFixture } from "../fixtures/stream-switch.mjs";

export async function verifyStreamSwitchLayout(chromium, url, output) {
  const profile = await mkdtemp(join(tmpdir(), "claudex-stream-layout-"));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_PATH,
    headless: true,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
  });
  await context.addInitScript(streamSwitchFixture);
  const page = await context.newPage();
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  const results = [];
  try {
    await page.goto(url);
    await page
      .locator(".thread-link")
      .filter({ has: page.getByText("流式对话 A", { exact: true }) })
      .first()
      .click();
    await page.locator(".reasoning-summary").waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (theme) => (document.documentElement.dataset.theme = theme),
          theme,
        );
        for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
          await zoom.selectOption(String(scale));
          await page.waitForFunction(
            (scale) => Math.abs(devicePixelRatio - scale) < 0.02,
            scale,
          );
          const editor = page.getByRole("textbox", {
            name: "消息",
            exact: true,
          });
          await editor.fill("缩放后仍可编辑");
          await editor.focus();
          assert(await editor.evaluate((e) => e === document.activeElement));
          const thought = page.locator(".reasoning-summary").first();
          assert.equal(await thought.locator(".markdown").count(), 0);
          await thought.locator("summary").click();
          await thought.locator(".markdown").waitFor();
          assert((await thought.textContent()).includes("第 1800 段"));
          await thought.locator("summary").click();
          await thought.locator(".markdown").waitFor({ state: "detached" });
          const metrics = await page.evaluate(() => ({
            dpr: devicePixelRatio,
            viewport: { width: innerWidth, height: innerHeight },
            overflow: document.documentElement.scrollWidth > innerWidth,
            nodes: document.querySelectorAll("*").length,
            hiddenFocused: !!document.activeElement.closest(".activity-body"),
          }));
          assert.equal(metrics.overflow, false);
          assert.equal(metrics.hiddenFocused, false);
          const show = page.getByRole("button", {
            name: "显示侧栏",
            exact: true,
          });
          if (await show.isVisible()) {
            await show.click();
            const close = page.getByRole("button", {
              name: "收起侧栏",
              exact: true,
            });
            await close.waitFor();
            await close.click();
            await page.locator("#project-sidebar").waitFor({ state: "hidden" });
            assert.equal(
              await page.evaluate(
                () => !!document.activeElement.closest("#project-sidebar"),
              ),
              false,
            );
          }
          await page.screenshot({
            path: join(output, `layout-${width}-${theme}-${scale}.png`),
          });
          results.push({ width, theme, scale, ...metrics });
        }
      }
    }
    await writeFile(
      join(output, "layout.json"),
      JSON.stringify(results, null, 2),
    );
  } finally {
    await zoom.selectOption("1");
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}
