import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { streamSwitchFixture } from "../fixtures/stream-switch.mjs";
import { verifyStreamSwitchLayout } from "./stream-switch-layout.mjs";

const before = process.env.BROWSER_BEFORE === "1";
const output = resolve(
  process.env.STREAM_SWITCH_OUTPUT_DIR ||
    `.cache/stream-switch/${before ? "before" : "after"}`,
);
const build = resolve(process.env.BROWSER_BUILD_DIR || "client/dist");
await mkdir(output, { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const server = http.createServer(async (request, response) => {
  if (serveDemoSession(request, response)) return;
  try {
    const path = new URL(request.url, "http://fixture").pathname;
    const body = await readFile(
      join(build, path === "/" ? "index.html" : path),
    );
    response
      .writeHead(200, {
        "Content-Type":
          {
            ".js": "text/javascript",
            ".css": "text/css",
            ".map": "application/json",
          }[extname(path)] || "text/html",
      })
      .end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  headless: true,
  args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.addInitScript(streamSwitchFixture);
const cdp = await page.context().newCDPSession(page);
const results = [];
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const snapshot = () =>
  page.evaluate(() => ({
    at: performance.now(),
    commits: streamFixture.commits,
    markdownRenders: streamFixture.markdownRenders,
    longTasks: streamFixture.longTasks,
    nodes: document.querySelectorAll("*").length,
    markdownNodes: document.querySelectorAll(".markdown").length,
    state: globalThis.__streamState
      ?.get()
      .items.map(({ id, type, summary, text }) => ({
        id,
        type,
        chars: text?.length || summary?.[0]?.text?.length || 0,
      })),
  }));
async function traceEnd(name) {
  const done = new Promise((r) => cdp.once("Tracing.tracingComplete", r));
  await cdp.send("Tracing.end");
  const { stream } = await done;
  let text = "";
  while (true) {
    const chunk = await cdp.send("IO.read", { handle: stream });
    text += chunk.data;
    if (chunk.eof) break;
  }
  await cdp.send("IO.close", { handle: stream });
  await writeFile(join(output, `${name}-trace.json`), text);
  const { traceEvents } = JSON.parse(text);
  const mainThreads = traceEvents.filter(
    (event) =>
      event.name === "thread_name" && event.args.name === "CrRendererMain",
  );
  return Math.max(
    0,
    ...traceEvents
      .filter(
        (event) =>
          event.name === "RunTask" &&
          mainThreads.some(
            ({ pid, tid }) => event.pid === pid && event.tid === tid,
          ),
      )
      .map((event) => (event.dur || 0) / 1000),
  );
}
try {
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const idle = page.getByRole("button", { name: /^对话 B/ });
  await idle.click();
  await page
    .getByText("对话 B 的内容。对话 A 正在后台输出。", { exact: true })
    .waitFor();
  for (const id of ["stream", "long"]) {
    await page.screenshot({ path: join(output, `${id}-before-switch.png`) });
    await cdp.send("Tracing.start", {
      categories:
        "devtools.timeline,v8,disabled-by-default-v8.cpu_profiler,disabled-by-default-devtools.timeline",
      transferMode: "ReturnAsStream",
    });
    const initial = await snapshot();
    await page.evaluate(() => {
      streamFixture.switchAt = performance.now();
    });
    await page
      .locator(".thread-link")
      .filter({
        has: page.getByText(
          id === "stream" ? "流式对话 A" : "长历史流式对话 A",
          { exact: true },
        ),
      })
      .first()
      .click();
    await page.locator(".reasoning-summary").first().waitFor();
    const first = await snapshot();
    const interactiveAt = await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      return performance.now() - streamFixture.switchAt;
    });
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    const inputStart = Date.now();
    await composer.fill("切回后可继续输入");
    const inputMs = Date.now() - inputStart;
    await page.screenshot({ path: join(output, `${id}-first-screen.png`) });
    const preBurst = await snapshot();
    await page.evaluate((id) => streamFixture.burst(id), id);
    await page.waitForFunction(
      () =>
        !globalThis.__streamState ||
        globalThis.__streamState.snapshot().items ===
          globalThis.__streamState.get().items,
    );
    await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    const continued = await snapshot();

    const pacedStart = await snapshot();
    const pacedMs = await page.evaluate(async (id) => {
      const start = performance.now();
      for (let n = 0; n < 20; n++) {
        streamFixture.burst(id, 1);
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
      return performance.now() - start;
    }, id);
    const pacedEnd = await snapshot();
    if (id === "long") {
      await page.evaluate(() => streamFixture.release());
      await page.waitForFunction(
        () => document.querySelectorAll(".user-message").length === 12,
      );
    }
    const after = await snapshot();
    const peak = Math.max(
      0,
      ...after.longTasks
        .filter((t) => t.startTime >= initial.at)
        .map((t) => t.duration),
    );
    results.push({
      id,
      switchMs: first.at - initial.at,
      interactiveAt,
      inputMs,
      longestTaskMs: peak,
      pacedMs,
      pacedCommits: pacedEnd.commits - pacedStart.commits,
      pacedMarkdownRenders:
        pacedEnd.markdownRenders - pacedStart.markdownRenders,
      burstEvents: 40,
      burstCommits: continued.commits - preBurst.commits,
      burstMarkdownRenders:
        continued.markdownRenders - preBurst.markdownRenders,
      initial,
      first,
      continued,
      after,
    });
    const mainThreadLongestTaskMs = await traceEnd(id);
    results.at(-1).mainThreadLongestTaskMs = mainThreadLongestTaskMs;
    await page.evaluate(
      (id) => streamFixture.answer(id, "已完整接续切换前的内容。"),
      id,
    );
    await page.getByText("已完整接续切换前的内容。", { exact: true }).waitFor();
    await page.evaluate(
      (id) => streamFixture.answer(id, "切回后继续实时输出。"),
      id,
    );
    await page
      .getByText("已完整接续切换前的内容。切回后继续实时输出。", {
        exact: true,
      })
      .waitFor();
    await page.screenshot({ path: join(output, `${id}-continued.png`) });
    const thought = page.locator(".reasoning-summary").first();
    await thought.locator("summary").click();
    await thought.locator(".activity-body .markdown").waitFor();
    const complete = await thought.locator(".markdown").textContent();
    const expected = await page.evaluate(
      (id) => streamFixture.streams[id].summary[0].text,
      id,
    );
    const actualText = complete.replace(/\s/g, "");
    const expectedText = expected
      .replace(/\*\*/g, "")
      .replace(/^- /gm, "")
      .replace(/\s/g, "");
    await writeFile(
      join(output, `${id}-content.json`),
      JSON.stringify({ actualText, expectedText }),
    );
    assert(
      actualText === expectedText,
      `展开全文比对：实际 ${actualText.length}，预期 ${expectedText.length}，末尾 ${actualText.slice(-120)} / ${expectedText.slice(-120)}`,
    );
    await thought.locator("summary").click();
    assert.equal(await composer.innerText(), "切回后可继续输入");
    if (!before) {
      assert(peak < 200, `切换最长任务 ${peak}ms`);
      assert(
        mainThreadLongestTaskMs < 200,
        `主线程最长任务 ${mainThreadLongestTaskMs}ms`,
      );
      assert(first.markdownNodes <= 1, "切回首屏只挂载用户输入的 Markdown");
      assert(
        continued.markdownRenders - preBurst.markdownRenders === 0,
        "折叠思考不重复解析正文",
      );
      assert(
        continued.commits - preBurst.commits <= 3,
        "40 个同帧增量合并发布",
      );
    }
    await idle.click();
    await page
      .getByText("对话 B 的内容。对话 A 正在后台输出。", { exact: true })
      .waitFor();
  }
  if (process.env.STREAM_SWITCH_LAYOUT === "1")
    await verifyStreamSwitchLayout(
      chromium,
      `http://127.0.0.1:${server.address().port}`,
      output,
    );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(
      {
        before,
        results,
        requests: await page.evaluate(() => streamFixture.requests),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify(
      results.map(
        ({
          id,
          switchMs,
          interactiveAt,
          inputMs,
          longestTaskMs,
          burstCommits,
          burstMarkdownRenders,
          first,
        }) => ({
          id,
          switchMs,
          interactiveAt,
          inputMs,
          longestTaskMs,
          burstCommits,
          burstMarkdownRenders,
          nodes: first.nodes,
          markdownNodes: first.markdownNodes,
        }),
      ),
    ),
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
