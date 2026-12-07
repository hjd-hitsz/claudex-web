import { backgroundTaskLabels } from "../../shared/background-task-state.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";

const output = resolve(".cache/w2/layout");
await mkdir(output, { recursive: true });
const serve = createStaticHandler(resolve("client/dist"));
const server = createServer((req, res) => {
  if (serveDemoSession(req, res)) return;
  return serve(req, res, new URL(req.url, "http://fixture").pathname);
});
server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const url = "http://127.0.0.1:" + server.address().port;
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const profile = await mkdtemp("/tmp/cx-w2-layout-");
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  executablePath: process.env.CHROME_PATH,
  args: ["--disable-gpu", "--no-sandbox"],
  viewport: { width: 1400, height: 920 },
});
const evidence = { layouts: [], states: [] };
const title = "运行完整项目回归并持续记录每个工作阶段的原生输出";
const statuses = [
  "starting",
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "orphaned",
  "unknown",
];
const all = statuses.map((status, n) => ({
  id: "task-" + n,
  threadId: "legacy",
  title,
  command: "node --test tests/" + "very-long-command/".repeat(16),
  source: n % 2 ? "native" : "managed",
  kind: n % 3 ? "command" : "subagent",
  status,
  startedAt: Date.now() - 65000,
  completedAt: [0, 1, 7].includes(n) ? undefined : Date.now(),
  canStop: n === 1,
  stopReason: "Antigravity 原生接口无法单独停止",
  owner:
    n % 2
      ? { kind: "agent", id: "child", label: "原生子代理输出核对与长名称布局" }
      : undefined,
}));
const snapshots = {
  tasks: all.filter((t) =>
    ["starting", "running", "unknown"].includes(t.status),
  ),
  completed: all
    .filter((t) => !["starting", "running", "unknown"].includes(t.status))
    .map((task) => ({
      ...task,
      source: "native",
      originTurnId: "legacy-turn",
    })),
};
try {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript({
    content: `const tasks=${JSON.stringify(snapshots)};const all=${JSON.stringify(all)};
    const data={backgroundListDelay:location.search.includes("loading")?2500:0,colorMode:"system",codexItems:[{id:"request",type:"userMessage",turnId:"legacy-turn",content:[{type:"text",text:"后台终端状态与长输出压测"}]},{id:"command",type:"commandExecution",turnId:"legacy-turn",command:"node --test tests/",status:"completed",aggregatedOutput:"LOG_END",exitCode:0},{id:"answer",type:"agentMessage",phase:"final_answer",turnId:"legacy-turn",text:"后台输出与结果核对。"}],backgroundSnapshots:{legacy:location.search.includes("failure")?{tasks:[],status:"failed",error:"原生执行记录暂时不可读取"}:location.search.includes("empty")?{tasks:[]}:tasks},backgroundOutputs:Object.fromEntries(all.map(t=>[t.id,{...t,output:"LOG_BEGIN\\n"+"原生日志输出\\n".repeat(3000)+"LOG_END",offset:12000,nextOffset:36000,bytes:36000,logIdentity:"fixture",logRevision:"one"}]))};(${backendFixture})(data);`,
  });
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const region = page.getByRole("region", { name: "后台终端", exact: true });
  async function overview() {
    await page.locator(".context-tools").waitFor();
    if (await button("展开对话详情").isVisible())
      await button("展开对话详情").click();
    await page.getByRole("navigation", { name: "工作区工具" }).waitFor();
  }
  for (const width of [1400, 390])
    for (const theme of ["light", "dark"])
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await page.setViewportSize({ width, height: 920 });
        await page.emulateMedia({ colorScheme: theme });
        await zoom.selectOption(String(scale));
        await page.goto(url);
        await overview();
        await region.locator(".background-task-row").nth(2).waitFor();
        const geometry = await page.evaluate(() => ({
          width: innerWidth,
          scroll: document.documentElement.scrollWidth,
          dpr: devicePixelRatio,
          rows: [...document.querySelectorAll(".background-task-row")].map(
            (row) => {
              const t = row.querySelector("strong"),
                icon = row.querySelector("svg"),
                r = t.getBoundingClientRect(),
                i = icon.getBoundingClientRect();
              return {
                title: t.textContent,
                nowrap: getComputedStyle(t).whiteSpace,
                iconOffset: i.y + i.height / 2 - r.y - r.height / 2,
                overlap: row.scrollWidth > row.clientWidth + 1,
              };
            },
          ),
        }));
        assert.ok(geometry.scroll <= geometry.width + 1);
        assert.ok(Math.abs(geometry.dpr - scale) < 0.02);
        await page.screenshot({ path: join(output, "latest.png") });
        assert.ok(
          geometry.rows.every(
            (r) =>
              r.nowrap === "nowrap" && Math.abs(r.iconOffset) < 2 && !r.overlap,
          ),
          JSON.stringify({ width, theme, scale, ...geometry }),
        );
        await page.screenshot({
          path: join(output, `matrix-${width}-${theme}-${scale}.png`),
          animations: "disabled",
        });
        evidence.layouts.push({ width, theme, scale, ...geometry });
      }
  await zoom.selectOption("1");
  await settings.close();
  for (const state of ["empty", "failure", "loading"]) {
    await page.goto(url + "/?" + state);
    await overview();
    if (state === "failure") {
      await region
        .getByRole("alert")
        .filter({ hasText: "原生执行记录暂时不可读取" })
        .waitFor();
    } else {
      if (state === "empty")
        await page.waitForFunction(() =>
          window.fixtureRequests.some(
            (r) => r.method === "thread/backgroundTasks/list",
          ),
        );
      assert.equal(await region.count(), 0, state + " 不显示任务说明或占位符");
    }
    await page.screenshot({ path: join(output, state + ".png") });
    evidence.states.push(state);
  }
  await page.goto(url);
  await overview();
  await region
    .getByRole("button", { name: new RegExp("^" + title) })
    .first()
    .click();
  await page
    .getByRole("region", { name: "后台终端输出" })
    .getByText("启动中", { exact: true })
    .waitFor();
  await page.screenshot({ path: join(output, "long-command-output.png") });
  await page.setViewportSize({ width: 1400, height: 920 });
  for (const [index, task] of snapshots.completed.entries()) {
    if (await button("折叠对话详情").isVisible())
      await button("折叠对话详情").click();
    const card = page
      .locator(".background-completion-receipt .delivery-summary")
      .nth(index);
    await card
      .getByText(backgroundTaskLabels[task.status], { exact: true })
      .waitFor();
    await card.click();
    const details = page.getByRole("region", { name: "后台终端输出" });
    await details
      .getByText(backgroundTaskLabels[task.status], { exact: true })
      .waitFor();
    await details.locator("pre").filter({ hasText: "LOG_END" }).waitFor();
    await page.screenshot({ path: join(output, `result-${task.status}.png`) });
    evidence.states.push(task.status);
  }
  assert.deepEqual(errors, []);
  evidence.passed = true;
  console.log(
    JSON.stringify({
      passed: true,
      layouts: evidence.layouts.length,
      states: evidence.states,
      output,
    }),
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
