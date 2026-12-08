import { displayedSeconds } from "../helpers/background-time-evidence.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";

const before = process.env.BROWSER_BEFORE === "1";
const output = resolve(
  process.env.BROWSER_OUTPUT_DIR ||
    `.cache/background-regression/${before ? "before" : "after"}`,
);
await mkdir(output, { recursive: true });
const build = resolve(process.env.BROWSER_BUILD_DIR || "client/dist");
const serve = createStaticHandler(build);
const server = createServer((req, res) => {
  if (serveDemoSession(req, res)) return;
  return serve(req, res, new URL(req.url, "http://fixture").pathname);
});
server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const origin = "http://127.0.0.1:" + server.address().port;
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const profile = await mkdtemp("/tmp/claudex-background-regression-");
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  executablePath: process.env.CHROME_PATH,
  args: ["--disable-gpu", "--no-sandbox"],
  viewport: { width: 1400, height: 920 },
});
const evidence = {
  build,
  before,
  protocol:
    "isolated fixture; relative 5-second timestamps, no real task execution",
  layouts: [],
};
try {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript({
    content: `
    const backend = new URLSearchParams(location.search).get("backend") || "codex";
    const state = new URLSearchParams(location.search).get("state") || "empty";
    const id = backend === "codex" ? "legacy" : "backend:"+backend+":background-demo";
    const title = "验证项目构建";
    const task={id:"build-task",threadId:id,title,command:"npm run build",status:state==="completed"?"completed":"running",source:backend==="codex"?"managed":"native",originTurnId:"legacy-turn",startedAt:Date.now()-5000,completedAt:state==="completed"?Date.now():undefined,canStop:backend!=="agy",stopReason:"Antigravity 原生接口无法单独停止"};
    const invalid = new URLSearchParams(location.search).get("invalid");
    if (invalid) {
      task.startedAt = ({zero:0,seconds:Date.now()/1000,microseconds:Date.now()*1000,future:Date.now()+60000,legacy:1700000000000})[invalid];
      if(invalid==="legacy") task.status="unknown";
    }
    window.fixtureTask=task;
    const items=[{id:"request",type:"userMessage",turnId:"legacy-turn",content:[{type:"text",text:"请运行项目构建并核对结果。"}]}];
    if(state==="completed") {
      items.push({id:"build-command",type:"commandExecution",turnId:"legacy-turn",command:"npm run build",status:"completed",aggregatedOutput:"BUILD_OK",exitCode:0});
      if(backend==="codex") items.push({id:"result",type:"functionCallOutput",name:"background_completed",turnId:"legacy-turn",output:JSON.stringify({results:[{job_id:task.id,title,status:"succeeded",duration_ms:5000,exit_code:0,output_tail:"BUILD_OK"}]})});
      items.push({id:"answer",type:"agentMessage",phase:"final_answer",turnId:"legacy-turn",text:"构建已完成，输出已核对。"});
    }
    const leakCompleted = new URLSearchParams(location.search).get("leakCompleted") === "1";
    const data={nativeDelegation:true,colorMode:"system",turnStartedAt:Date.now()/1000-5,turnCompletedAt:Date.now()/1000,codexItems:items,backendSettings:Object.fromEntries(["codex","claude","agy"].map(b=>[b,{enabled:b===backend,ready:true}])),backgroundSnapshots:{[id]:{tasks:state==="running"?[task]:leakCompleted?[{...task,status:"completed",completedAt:Date.now()}]:[],completed:state==="completed"?[task]:[]}},backgroundOutputs:{[task.id]:{...task,output:state==="completed"?"BUILD_BEGIN\\nBUILD_OK":"BUILD_BEGIN\\ncompiling…"}}};
    const fixture=${JSON.stringify(backendFixture.toString())};
    const source=fixture.replaceAll('"legacy"',JSON.stringify(id)).replaceAll('legacy:',JSON.stringify(id)+':');
    (0,eval)("("+source+")")(data);
  `,
  });
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  const button = (name) => page.getByRole("button", { name, exact: true });
  for (const backend of before ? ["codex"] : ["codex", "claude", "agy"])
    for (const width of [1400, 390])
      for (const theme of ["light", "dark"])
        for (const scale of before ? [1] : [0.8, 1, 1.25, 1.5, 2])
          for (const state of ["empty", "running", "completed"]) {
            await page.setViewportSize({ width, height: 920 });
            await page.emulateMedia({ colorScheme: theme });
            await zoom.selectOption(String(scale));
            await page.goto(`${origin}/?backend=${backend}&state=${state}`);
            await page.locator(".context-tools").waitFor();
            if (await button("展开对话详情").isVisible())
              await button("展开对话详情").click();
            await page
              .getByRole("navigation", { name: "工作区工具" })
              .waitFor();
            const region = page.getByRole("region", {
              name: "后台终端",
              exact: true,
            });
            if (state === "running") {
              await region.locator(".background-task-row").waitFor();
              const time = await region
                .locator(".background-task-times")
                .innerText();
              const observed = await page.evaluate(() => ({
                now: Date.now(),
                startedAt: window.fixtureTask.startedAt,
              }));
              const seconds = displayedSeconds(time);
              assert.ok(
                seconds >=
                  Math.floor((observed.now - observed.startedAt) / 1000) - 1 &&
                  seconds <=
                    Math.floor((observed.now - observed.startedAt) / 1000),
                JSON.stringify({ time, ...observed }),
              );
              assert.doesNotMatch(
                await page.locator("body").innerText(),
                /当前模型不可用/,
              );
              assert.equal(
                await region
                  .getByRole("button", {
                    name: "停止 验证项目构建",
                    exact: true,
                  })
                  .isEnabled(),
                backend !== "agy",
              );
              await region.locator(".background-task-select").click();
              await page
                .getByRole("region", { name: "后台终端输出" })
                .locator("pre")
                .filter({ hasText: "BUILD_BEGIN" })
                .waitFor();
              await button("返回概览").click();
            } else if (state === "completed") {
              const card = page.locator(
                ".background-completion-receipt .delivery-summary",
              );
              await card.waitFor();
              if (!before)
                assert.equal(await region.count(), 0, "完成任务退出概览");
              if (await button("折叠对话详情").isVisible())
                await button("折叠对话详情").click();
              await card.click();
              await page
                .getByRole("region", { name: "后台终端输出" })
                .locator("pre")
                .filter({ hasText: "BUILD_OK" })
                .waitFor();
            } else if (!before) {
              // The workspace is loaded; empty background sections contribute no text or marker.
              assert.equal(await region.count(), 0);
              assert.equal(
                await page
                  .locator(
                    ".background-task-placeholder,.background-task-counts,.background-task-history-count",
                  )
                  .count(),
                0,
              );
            }
            if (!before) {
              const text = await page.locator(".context-workspace").innerText();
              assert.doesNotMatch(
                text,
                /\d+ 个运行中|已结束 \d+ 个|项目托管|原生任务|当前对话没有后台任务/,
              );
            }
            const geometry = await page.evaluate(() => ({
              dpr: devicePixelRatio,
              width: innerWidth,
              scroll: document.documentElement.scrollWidth,
              backgroundText:
                document.querySelector(".context-background-tasks")
                  ?.innerText || "",
              theme: document.documentElement.dataset.theme,
              startedAt: window.fixtureTask?.startedAt,
              capturedAt: Date.now(),
            }));
            assert.ok(Math.abs(geometry.dpr - scale) < 0.02);
            assert.ok(geometry.scroll <= geometry.width + 1);
            if (!before && state === "running") {
              const shown = displayedSeconds(geometry.backgroundText);
              const actual = Math.floor(
                (geometry.capturedAt - geometry.startedAt) / 1000,
              );
              assert.ok(
                shown >= actual - 2 && shown <= actual,
                JSON.stringify({ shown, actual, ...geometry }),
              );
            }
            await page.screenshot({
              path: join(
                output,
                `${backend}-${state}-${width}-${theme}-${scale}.png`,
              ),
              animations: "disabled",
            });
            evidence.layouts.push({
              backend,
              state,
              width,
              theme,
              scale,
              ...geometry,
            });
            if (width === 390 && scale === 1 && state === "empty" && !before) {
              await button("显示侧栏").click();
              await button("收起侧栏").click();
              assert.ok(
                await page.evaluate(
                  () => !document.activeElement?.closest(".sidebar"),
                ),
              );
            }
          }
  await zoom.selectOption("1");
  if (!before) {
    await page.setViewportSize({ width: 1400, height: 920 });
    for (const invalid of [
      "missing",
      "zero",
      "seconds",
      "microseconds",
      "future",
      "legacy",
    ]) {
      await page.goto(
        origin + "/?backend=codex&state=running&invalid=" + invalid,
      );
      await page.locator(".context-tools").waitFor();
      if (await button("展开对话详情").isVisible())
        await button("展开对话详情").click();
      await page.locator(".background-task-row").waitFor();
      assert.equal(
        await page.locator(".background-task-times").count(),
        0,
        invalid,
      );
      await page.screenshot({
        path: join(output, "invalid-" + invalid + ".png"),
        animations: "disabled",
      });
    }
    evidence.invalidTimes = [
      "missing",
      "zero",
      "seconds",
      "microseconds",
      "future",
      "legacy",
    ];
    await page.goto(origin + "/?backend=codex&state=completed&leakCompleted=1");
    await page.locator(".context-tools").waitFor();
    if (await button("展开对话详情").isVisible())
      await button("展开对话详情").click();
    await page.getByRole("navigation", { name: "工作区工具" }).waitFor();
    await page.waitForFunction(() =>
      window.fixtureRequests.some(
        (r) => r.method === "thread/backgroundTasks/list",
      ),
    );
    assert.equal(
      await page.getByRole("region", { name: "后台终端", exact: true }).count(),
      0,
      "终态任务不得显示在右边栏后台终端",
    );
    await page.screenshot({
      path: join(output, "leak-completed-filtered.png"),
      animations: "disabled",
    });
  }
  await settings.close();
  assert.deepEqual(errors, []);
  evidence.passed = true;
  evidence.buildInfo = JSON.parse(
    await readFile(process.env.BROWSER_BUILD_INFO || "build-info.json", "utf8"),
  );
  console.log(
    JSON.stringify({ passed: true, layouts: evidence.layouts.length, output }),
  );
} finally {
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await context.close();
  await new Promise((r) => server.close(r));
  await rm(profile, { recursive: true, force: true });
}
