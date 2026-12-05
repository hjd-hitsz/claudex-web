import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { subagentLayoutFixture } from "../helpers/subagent-layout-fixture.mjs";
import { verifySubagentFocus } from "../helpers/subagent-focus.mjs";
const before = process.env.BROWSER_BEFORE === "1";
const build = resolve(process.env.BROWSER_BUILD_DIR || "client/dist");
const output = resolve(
  process.env.SUBAGENT_LAYOUT_OUTPUT || ".cache/subagent-visual-review/after",
);
await mkdir(output, { recursive: true });
const serve = createStaticHandler(build);
const server = createServer((request, response) => {
  if (serveDemoSession(request, response)) return;
  return serve(
    request,
    response,
    new URL(request.url, "http://fixture").pathname,
  );
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const profile = await mkdtemp(join(tmpdir(), "claudex-subagent-layout-"));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH,
  headless: true,
  viewport: { width: 1440, height: 1000 },
  args: ["--no-sandbox", "--disable-gpu", "--no-proxy-server"],
  env: {
    ...process.env,
    XDG_CACHE_HOME: join(profile, "xdg-cache"),
    XDG_CONFIG_HOME: join(profile, "xdg-config"),
  },
});
const results = { before, build, cases: [], focus: [], errors: [] };
try {
  const settings = await browser.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  await zoom.waitFor();
  for (const delegated of [true, false]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => results.errors.push(error.message));
    await page.addInitScript(subagentLayoutFixture, { delegated });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page
      .locator('.context-tools button[aria-label="展开对话详情"]')
      .click();
    await page.locator(".context-agent-list button").first().click();
    await page
      .locator(".subagent-history")
      .getByText("本轮记录核对完成，末次追加已经显示。", { exact: true })
      .last()
      .waitFor();
    await page.locator(".subagent-meta .delegation-context").waitFor();
    for (const error of [false, true]) {
      if (error) {
        await page.evaluate(() => {
          window.layoutFixture.failTurns = true;
          window.layoutFixture.socket.onmessage({
            data: JSON.stringify({
              method: "thread/reverted",
              params: { threadId: window.layoutFixture.childId },
            }),
          });
        });
        await page.locator('.subagent-errors [role="alert"]').waitFor();
        await page
          .locator(".subagent-history")
          .getByText("本轮记录核对完成，末次追加已经显示。", { exact: true })
          .last()
          .waitFor();
      }
      const views = [390, 1440].flatMap((width) =>
        [0.8, 1, 1.25, 1.5, 2].flatMap((scale) =>
          ["light", "dark"].map((theme) => ({ width, scale, theme })),
        ),
      );
      const selectedViews = process.env.SUBAGENT_LAYOUT_COMPACT
        ? [{ width: 390, scale: 2, theme: "light" }]
        : views;
      for (const { width, scale, theme } of selectedViews) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 1000,
        });
        await zoom.selectOption(String(scale));
        await page.bringToFront();
        await page.waitForFunction(
          (scale) => Math.abs(devicePixelRatio - scale) < 0.02,
          scale,
        );
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
        }, theme);
        await page.waitForFunction(
          () =>
            document.querySelector(".context-workspace").getBoundingClientRect()
              .left >= 0,
        );
        const overflow = page.locator(".subagent-meta-overflow summary");
        const viaOverflow = await overflow.isVisible();
        if (viaOverflow) {
          await overflow.focus();
          await page.keyboard.press("Enter");
          const popup = page.locator(
            ".subagent-meta-overflow .subagent-meta-fields",
          );
          await popup.waitFor();
          const text = await popup.innerText();
          for (const field of [
            "fixture-model",
            "思考强度 高",
            "10,671",
            "200,000",
            "3 次",
          ])
            assert(
              text.includes(field),
              "执行信息入口应保留完整字段: " + field,
            );
          assert(
            await popup.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
          );
          await page.screenshot({
            path: join(
              output,
              `${delegated ? "delegated" : "native"}-${width}-${100 * scale}-${error ? "error" : "normal"}-${theme}-fields.png`,
            ),
          });
          await page.keyboard.press("Escape");
          assert.equal(
            await page
              .locator(".subagent-meta-overflow")
              .evaluate((e) => e.open),
            false,
          );
          assert(await overflow.evaluate((e) => e === document.activeElement));
        }
        const measurements = [];
        for (const position of [
          "bottom",
          7,
          13,
          37,
          183,
          351,
          719,
          "middle",
          ...Array.from({ length: 24 }, (_, i) => ({ tail: 3 * i + 1 })),
          "bottom",
        ]) {
          await page
            .locator(".subagent-history")
            .evaluate((element, position) => {
              element.scrollTop =
                position === "bottom"
                  ? element.scrollHeight
                  : position === "middle"
                    ? (element.scrollHeight - element.clientHeight) / 2
                    : typeof position === "object"
                      ? element.scrollHeight -
                        element.clientHeight -
                        position.tail
                      : position;
            }, position);
          await page.evaluate(
            () =>
              new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              ),
          );
          const value = await page.evaluate(() => {
            const history = document.querySelector(".subagent-history"),
              meta = document.querySelector(".subagent-meta"),
              panel = document.querySelector(".context-workspace"),
              alert = document.querySelector(".subagent-errors");
            const top = history.getBoundingClientRect().top;
            const mask =
              parseFloat(
                getComputedStyle(history).getPropertyValue(
                  "--subagent-clipped-line",
                ),
              ) || 0;
            const walker = document.createTreeWalker(
                history,
                NodeFilter.SHOW_TEXT,
              ),
              range = document.createRange();
            const partial = [],
              visible = [];
            while (walker.nextNode()) {
              const n = walker.currentNode;
              if (!n.textContent.trim()) continue;
              const bounds = n.parentElement.getBoundingClientRect();
              if (
                bounds.bottom <= top + mask ||
                bounds.top >= top + history.clientHeight
              )
                continue;
              range.selectNodeContents(n);
              for (const r of range.getClientRects()) {
                if (r.top < top + mask - 0.1 && r.bottom > top + mask + 0.1)
                  partial.push({
                    top: r.top - top,
                    bottom: r.bottom - top,
                    text: n.textContent.slice(0, 25),
                  });
                if (
                  r.top >= top + mask &&
                  r.bottom <= top + history.clientHeight
                )
                  visible.push({ top: r.top - top, bottom: r.bottom - top });
              }
            }
            const fields = [...meta.querySelectorAll("span, dt, dd")]
              .filter(
                (e) =>
                  e.textContent.trim() &&
                  e.getClientRects().length &&
                  !e.closest("details:not([open])"),
              )
              .map((e) => {
                const r = e.getBoundingClientRect(),
                  m = meta.getBoundingClientRect();
                return {
                  text: e.textContent,
                  inside:
                    r.left >= m.left - 1 &&
                    r.right <= m.right + 1 &&
                    r.top >= m.top - 1 &&
                    r.bottom <= m.bottom + 1,
                };
              });
            return {
              width: innerWidth,
              dpr: devicePixelRatio,
              panelWidth: panel.getBoundingClientRect().width,
              metaFont: getComputedStyle(meta).fontSize,
              bodyFont: getComputedStyle(
                history.querySelector(".markdown") || history,
              ).fontSize,
              historyWidth: history.clientWidth,
              historyScrollWidth: history.scrollWidth,
              metaWidth: meta.clientWidth,
              metaScrollWidth: meta.scrollWidth,
              gap: top - (alert || meta).getBoundingClientRect().bottom,
              scrollTop: history.scrollTop,
              mask,
              partial,
              completeLines: visible.length,
              fields,
            };
          });
          measurements.push({ position, ...value });
          results.lastMeasurement = {
            delegated,
            error,
            width,
            scale,
            theme,
            position,
            ...value,
          };
          if (!before) {
            assert(
              value.metaScrollWidth <= value.metaWidth + 1,
              "状态行横向溢出",
            );
            assert(
              value.historyScrollWidth <= value.historyWidth + 1,
              "正文横向溢出",
            );
            assert(
              value.fields.every((field) => field.inside),
              "状态字段超出面板",
            );
            assert(value.gap >= 11.5, "固定顶部间距不足");
            assert.equal(
              value.partial.length,
              0,
              "正文顶部仍有残行: " + JSON.stringify(value.partial),
            );
            assert(value.completeLines > 0, "首行完整正文应可见");
          }
        }
        const name = `${delegated ? "delegated" : "native"}-${width}-${100 * scale}-${error ? "error" : "normal"}-${theme}`;
        await page.screenshot({ path: join(output, name + ".png") });
        results.cases.push({
          name,
          delegated,
          error,
          width,
          scale,
          theme,
          viaOverflow,
          measurements,
        });
      }
      if (error) {
        await page.evaluate(() => {
          window.layoutFixture.failTurns = false;
        });
        await page
          .getByRole("button", { name: "重试读取", exact: true })
          .focus();
        await page.keyboard.press("Enter");
        await page
          .locator('.subagent-errors [role="alert"]')
          .waitFor({ state: "hidden" });
        await page
          .locator(".subagent-history")
          .getByText("本轮记录核对完成，末次追加已经显示。", { exact: true })
          .last()
          .waitFor();
      }
    }
    if (!before) {
      results.focus.push(
        await verifySubagentFocus(page, zoom, output, delegated),
      );
      const longModel = "model-" + "long-provider-alias-".repeat(10);
      await page.evaluate((model) => {
        window.layoutFixture.child.model = model;
        window.layoutFixture.socket.onmessage({
          data: JSON.stringify({
            method: "thread/reverted",
            params: { threadId: window.layoutFixture.childId },
          }),
        });
      }, longModel);
      await zoom.selectOption("1");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => devicePixelRatio === 1);
      await page
        .locator(".subagent-meta")
        .getByText(new RegExp(longModel))
        .waitFor();
      assert(
        await page
          .locator(".subagent-meta")
          .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
      );
      await page.screenshot({
        path: join(
          output,
          `${delegated ? "delegated" : "native"}-long-model.png`,
        ),
      });
      await page.setViewportSize({ width: 260, height: 562 });
      const summary = page.locator(".subagent-meta-overflow summary");
      await summary.click();
      await page
        .getByRole("group", { name: "完整执行信息", exact: true })
        .focus();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await summary.waitFor({ state: "detached" });
      assert(
        await page
          .locator(".subagent-meta")
          .evaluate((e) => e === document.activeElement),
      );
    }
    await page.close();
  }
  assert.deepEqual(results.errors, []);
  results.passed = true;
} finally {
  if (!results.passed)
    await browser
      .pages()
      .at(-1)
      ?.screenshot({ path: join(output, "failure.png") });
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(results, null, 2),
  );
  await browser.close();
  await new Promise((done) => server.close(done));
  await rm(profile, { recursive: true, force: true });
}
console.log(
  JSON.stringify({
    output,
    cases: results.cases.length,
    passed: results.passed,
  }),
);
