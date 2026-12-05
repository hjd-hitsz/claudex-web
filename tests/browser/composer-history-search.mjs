import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { historyPerformanceFixture } from "../fixtures/history-performance.mjs";
import { composerReferenceFixture } from "../fixtures/composer-references.mjs";
import {
  conversationSearchFixture,
  conversationSearchThreads,
} from "../fixtures/conversation-search.mjs";
import { listReferenceThreads } from "../../server/src/conversation-manager/catalog.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const before = process.env.BROWSER_BEFORE === "1";
const build = process.env.BROWSER_BUILD_DIR || join(root, "client/dist");
const output =
  process.env.BROWSER_OUTPUT_DIR ||
  join(root, ".cache/mention-history", before ? "before" : "after");
await mkdir(output, { recursive: true });
const backendRequests = [];
const instances = new Map(
  ["codex", "claude"].map((id) => [
    id,
    { backend: { id, enabled: true }, adapter: { ready: true } },
  ]),
);
async function catalogue(query) {
  return listReferenceThreads(
    { query },
    {
      instances,
      conversations: {
        listActivity: async () => ({ activities: [], complete: true }),
        catalogRecord: (thread, backendId) => ({ ...thread, backendId }),
      },
      async call(entry, method, params) {
        assert.equal(method, "thread/list");
        backendRequests.push({ backendId: entry.backend.id, ...params });
        const q = params.searchTerm?.toLowerCase() || "";
        return {
          data: conversationSearchThreads
            .filter(
              (thread) =>
                thread.backendId === entry.backend.id &&
                `${thread.name || thread.title || ""} ${thread.cwd} ${thread.id}`
                  .toLowerCase()
                  .includes(q),
            )
            .slice(0, params.limit),
        };
      },
    },
  );
}
const server = http.createServer(async (request, response) => {
  if (serveDemoSession(request, response)) return;
  try {
    const path = new URL(request.url, "http://fixture");
    if (path.pathname === "/catalog") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(await catalogue(path.searchParams.get("query"))));
      return;
    }
    let body = await readFile(
      join(build, path.pathname === "/" ? "index.html" : path.pathname),
    );
    if (path.pathname === "/")
      body = body
        .toString()
        .replace(
          "<head>",
          `<head><script>(${historyPerformanceFixture.toString()})();(${composerReferenceFixture.toString()})();(${conversationSearchFixture.toString()})();</script>`,
        );
    response
      .writeHead(200, {
        "Content-Type":
          path.pathname === "/"
            ? "text/html"
            : {
                ".js": "text/javascript",
                ".css": "text/css",
                ".png": "image/png",
                ".ico": "image/x-icon",
              }[extname(path.pathname)] || "application/octet-stream",
      })
      .end(body);
  } catch (error) {
    response.writeHead(500).end(error.message);
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const profile = await mkdtemp(join(tmpdir(), "claudex-history-search-"));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH,
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: ["--no-sandbox", "--no-proxy-server"],
});
try {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByRole("button", { name: /^简短对话/ }).click();
  const field = page.locator(".markdown-composer .ProseMirror");
  const list = page.getByRole("listbox", { name: "引用建议" });
  await field.waitFor();
  async function query(text) {
    await field.fill("");
    await field.fill("@" + text);
    await list.waitFor();
  }
  async function labels(expected) {
    await page.waitForFunction(
      (expected) =>
        JSON.stringify(
          [
            ...document.querySelectorAll('.shortcut-options [role="option"] b'),
          ].map((element) => element.textContent),
        ) === JSON.stringify(expected),
      expected,
    );
    await page
      .getByText("搜索项目文件…", { exact: true })
      .waitFor({ state: "hidden" });
  }
  const projectLabels = [
    "RRT 碰撞检测",
    "marsupial 工作日志",
    "车体形状与局部规划",
  ];
  await query("marsupial");
  await labels(before ? ["marsupial 工作日志"] : projectLabels);
  await page.screenshot({ path: join(output, "project-light.png") });
  if (before) {
    await query("/demo/marsupial");
    await list.getByText("没有匹配项，继续输入以搜索。").waitFor();
    assert.equal(
      await page.evaluate(() =>
        window.historySearch.requests.some(
          ({ params }) => params.query === "/demo/marsupial",
        ),
      ),
      false,
    );
    await page.screenshot({ path: join(output, "directory-light.png") });
    console.log("PASS 基线复现：项目查询丢失 cwd 命中，目录查询未请求会话目录");
  } else {
    const scenarios = [
      "project",
      "directory",
      "title",
      "empty",
      "rapid",
      "escape",
    ];
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      if (width === 390) {
        await page
          .getByRole("button", { name: "显示侧栏", exact: true })
          .waitFor();
        await page
          .getByRole("button", { name: "显示侧栏", exact: true })
          .click();
        await page
          .getByRole("button", { name: "收起侧栏", exact: true })
          .click();
        assert.equal(
          await page.evaluate(
            () =>
              !!document
                .querySelector(".sidebar")
                ?.contains(document.activeElement),
          ),
          false,
        );
      }
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (theme) => (document.documentElement.dataset.theme = theme),
          theme,
        );
        for (const scenario of scenarios) {
          if (scenario === "project") {
            await query("marsupial");
            await labels(projectLabels);
          } else if (scenario === "directory") {
            await query("/demo/marsupial");
            await labels(["RRT 碰撞检测", "车体形状与局部规划"]);
          } else if (scenario === "title") {
            await query("碰撞检测");
            await labels(["RRT 碰撞检测"]);
          } else if (scenario === "empty") {
            await query("不存在的会话123");
            await list.getByText("没有匹配项，继续输入以搜索。").waitFor();
            assert.equal(await list.getByRole("option").count(), 0);
          } else if (scenario === "rapid") {
            await page.evaluate(
              () => (window.historySearch.hold = "marsupial"),
            );
            await query("marsupial");
            await page.waitForFunction(
              () => window.historySearch.pending.length === 1,
            );
            await query("训练");
            await labels(["训练吞吐优化"]);
            await page.evaluate(() => {
              window.historySearch.hold = null;
              window.historySearch.pending
                .splice(0)
                .forEach((respond) => respond());
            });
            await page.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(resolve)),
                ),
            );
            await labels(["训练吞吐优化"]);
            assert.equal(await field.textContent(), "@训练");
          } else {
            await query("marsupial");
            await labels(projectLabels);
            await page.keyboard.press("Escape");
            await list.waitFor({ state: "hidden" });
            assert.equal(await field.textContent(), "@marsupial");
            assert(
              await field.evaluate((element) =>
                element.contains(document.activeElement),
              ),
            );
          }
          await page.screenshot({
            path: join(output, `${scenario}-${width}-${theme}.png`),
          });
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const [text, label, kind] of [
      ["sample.js", "sample.js", "file"],
      ["资料", "资料", "directory"],
      ["demo-skill", "demo-skill", "skill"],
      ["碰撞检测", "RRT 碰撞检测", "thread"],
    ]) {
      await query(text);
      const option = list
        .getByRole("option")
        .filter({ hasText: label })
        .first();
      await option.hover();
      await page.keyboard.press("Enter");
      await list.waitFor({ state: "hidden" });
      assert.equal(
        await field.locator(`[data-reference-kind="${kind}"]`).textContent(),
        label,
      );
    }
    await query("sample");
    await list.getByRole("option").filter({ hasText: "sample.js" }).hover();
    await page.keyboard.press("Tab");
    assert.equal(await field.textContent(), "@sample.js");
    assert.equal(await field.locator(".document-reference").count(), 0);
    await list.getByRole("option").filter({ hasText: "sample.js" }).waitFor();
    await page.keyboard.press("Escape");
    await field.fill("/demo");
    await page
      .getByRole("listbox", { name: "快捷命令", exact: true })
      .getByRole("option")
      .filter({ hasText: "demo-skill" })
      .waitFor();
    await page.keyboard.press("Escape");
    await query("资料/");
    await list.getByRole("option").filter({ hasText: "sample.js" }).waitFor();
    assert.equal(
      await list.getByRole("option").filter({ hasText: "demo-skill" }).count(),
      0,
    );
    await page.keyboard.press("Escape");

    const settings = await context.newPage();
    await settings.goto("chrome://settings/appearance");
    const zoom = settings.locator("#zoomLevel");
    const originalZoom = await zoom.inputValue();
    const metrics = [];
    try {
      for (const width of [1280, 390])
        for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
          await page.setViewportSize({ width, height: 900 });
          await zoom.selectOption(String(scale));
          await query("marsupial");
          await labels(projectLabels);
          const row = await page
            .locator(".shortcut-popover")
            .evaluate((element) => ({
              left: element.getBoundingClientRect().left,
              right: element.getBoundingClientRect().right,
              viewport: innerWidth,
              dpr: devicePixelRatio,
              scroll: element.scrollWidth,
              client: element.clientWidth,
            }));
          assert(
            row.left >= -1 && row.right <= row.viewport + 1,
            JSON.stringify(row),
          );
          assert(row.scroll <= row.client + 1, JSON.stringify(row));
          metrics.push({ width, scale, ...row });
          for (const theme of ["light", "dark"]) {
            await page.evaluate(
              (theme) => (document.documentElement.dataset.theme = theme),
              theme,
            );
            await page.screenshot({
              path: join(output, `zoom-${width}-${scale}-${theme}.png`),
            });
          }
        }
    } finally {
      await zoom.selectOption(originalZoom);
      await settings.close();
    }
    await writeFile(
      join(output, "zoom.json"),
      JSON.stringify(metrics, null, 2),
    );
    assert(
      backendRequests.some(
        ({ searchTerm }) => searchTerm === "/demo/marsupial",
      ),
    );
    console.log(
      "PASS 项目名、完整目录、标题、空态、延迟响应隔离、Esc、文件/目录/技能/会话 Enter、文件 Tab、斜杠技能、深浅主题、窄屏侧栏及 80%～200% 实际缩放",
    );
  }
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "backend-requests.json"),
    JSON.stringify(backendRequests, null, 2),
  );
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
  await new Promise((resolve) => server.close(resolve));
}
