import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";
import { agyTaskStopFixture } from "../helpers/agy-task-stop-fixture.mjs";

const output = resolve(
  process.env.BROWSER_OUTPUT_DIR || ".cache/agy-task-stop/browser",
);
await mkdir(output, { recursive: true });
const f = await agyTaskStopFixture();
const serve = createStaticHandler(resolve("client/dist"));
const server = createServer((req, res) => {
  if (!serveDemoSession(req, res))
    return serve(req, res, new URL(req.url, "http://fixture").pathname);
});
server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const profile = await mkdtemp("/tmp/agy-stop-browser-");
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  executablePath: process.env.CHROME_PATH,
  args: ["--disable-gpu", "--no-sandbox"],
  viewport: { width: 1400, height: 920 },
});
const evidence = {
  kind: "production browser and AGY adapter, real managed processes, synthetic ACP v1 CLI; no AGY account",
  before: await f.request("thread/backgroundTasks/list"),
  nativeBefore: await f.nativeAlive(),
  layouts: [],
  appSha256: createHash("sha256")
    .update(await readFile("client/dist/app.js"))
    .digest("hex"),
};
try {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("ownedBackgroundRpc", (method, params) =>
    f.request(method, { ...params, threadId: "main" }),
  );
  await page.addInitScript({
    content: `
    const id="backend:agy:main";
    const data={nativeDelegation:true,colorMode:"system",turnStartedAt:Date.now()/1000-5,turnCompletedAt:Date.now()/1000,codexItems:[{id:"request",type:"userMessage",turnId:"legacy-turn",content:[{type:"text",text:"启动两项后台任务，只停止第一项，保留第二项及原生会话。"}]},{id:"answer",type:"agentMessage",phase:"final_answer",turnId:"legacy-turn",text:"两项任务已经启动，可在后台终端查看输出并单独停止。"}],backendSettings:{codex:{enabled:false,ready:false},claude:{enabled:false,ready:false},agy:{enabled:true,ready:true}}};
    const source=${JSON.stringify(backendFixture.toString())}.replaceAll('旧版未分类与 Markdown','AGY 单项停止验证').replaceAll('"legacy"',JSON.stringify(id)).replaceAll('legacy:',JSON.stringify(id)+':');
    (0,eval)("("+source+")")(data);
    const send=WebSocket.prototype.send;
    WebSocket.prototype.send=function(raw){const m=JSON.parse(raw);if(m.method?.startsWith("thread/backgroundTasks/")){window.ownedBackgroundRpc(m.method,m.params).then(result=>this.onmessage({data:JSON.stringify({id:m.id,result})}),error=>this.onmessage({data:JSON.stringify({id:m.id,error:{code:-32000,message:error.message}})}));}else send.call(this,raw);};
  `,
  });
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const region = page.getByRole("region", { name: "后台终端", exact: true });
  const log = page.getByRole("region", { name: "后台终端输出", exact: true });
  async function overview() {
    if (await button("返回概览").isVisible()) await button("返回概览").click();
    if (await button("展开对话详情").isVisible())
      await button("展开对话详情").click();
    await region.waitFor();
  }
  async function matrix(stage, check) {
    for (const width of [1400, 390])
      for (const theme of ["light", "dark"])
        for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
          await page.setViewportSize({ width, height: 920 });
          await page.emulateMedia({ colorScheme: theme });
          await zoom.selectOption(String(scale));
          await page.waitForFunction(
            (expected) => Math.abs(devicePixelRatio - expected) < 0.02,
            scale,
          );
          await check();
          const geometry = await page.evaluate(() => ({
            dpr: devicePixelRatio,
            width: innerWidth,
            scroll: document.documentElement.scrollWidth,
            theme: document.documentElement.dataset.theme,
          }));
          assert(Math.abs(geometry.dpr - scale) < 0.02);
          assert(geometry.scroll <= geometry.width + 1);
          const screenshot = `${stage}-${width}-${theme}-${scale}.png`;
          await page.screenshot({
            path: join(output, screenshot),
            animations: "disabled",
          });
          evidence.layouts.push({
            stage,
            width,
            theme,
            scale,
            screenshot,
            ...geometry,
          });
        }
    await zoom.selectOption("1");
    await page.setViewportSize({ width: 1400, height: 920 });
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.locator(".context-tools").waitFor();
  await overview();
  await matrix("before", async () => {
    await region.locator(".background-task-row").nth(2).waitFor();
    assert.equal(await button("停止 第一项：停止目标").isEnabled(), true);
    assert.equal(await button("停止 第二项：保留并完成").isEnabled(), true);
    const native = button("停止 原生后台任务");
    assert.equal(await native.isDisabled(), true);
    assert.match(await native.getAttribute("title"), /ACP session\/cancel/);
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /当前模型不可用|\d+ 个运行中|已结束 \d+ 个|项目托管/,
    );
  });
  await region
    .locator(".background-task-select")
    .filter({ hasText: "原生后台任务" })
    .click();
  await log
    .locator("pre")
    .filter({ hasText: "NATIVE_SESSION_INTACT" })
    .waitFor();
  assert.equal(
    await log.getByRole("button", { name: "停止", exact: true }).isDisabled(),
    true,
  );
  await log.getByText(/ACP session\/cancel/).waitFor();
  await page.screenshot({ path: join(output, "native-reason.png") });
  await overview();
  await region
    .locator(".background-task-select")
    .filter({ hasText: "第一项：停止目标" })
    .click();
  await log.locator("pre").filter({ hasText: "FIRST_ALIVE" }).waitFor();
  await log.getByRole("button", { name: "停止", exact: true }).click();
  await log.getByRole("status").filter({ hasText: "已停止" }).waitFor();
  evidence.afterStop = await f.request("thread/backgroundTasks/list");
  assert.equal(
    evidence.afterStop.completed.find((t) => t.id === f.first.id).status,
    "cancelled",
  );
  assert.equal(
    evidence.afterStop.tasks.find((t) => t.id === f.second.id).status,
    "running",
  );
  await matrix("stopped-output", async () => {
    assert.match(await log.innerText(), /已停止/);
    assert.equal(
      await log.getByRole("button", { name: "停止", exact: true }).count(),
      0,
    );
  });
  await overview();
  await matrix("after-stop", async () => {
    await region.locator(".background-task-row").nth(1).waitFor();
    assert.equal(await region.locator(".background-task-row").count(), 2);
    assert.equal(await button("停止 第二项：保留并完成").isEnabled(), true);
    assert.equal(await button("停止 原生后台任务").isDisabled(), true);
  });
  await region
    .locator(".background-task-select")
    .filter({ hasText: "第二项：保留并完成" })
    .click();
  await log.locator("pre").filter({ hasText: "第二项" }).waitFor();
  await f.release();
  await log.getByRole("status").filter({ hasText: "已完成" }).waitFor();
  await log.locator("pre").filter({ hasText: "SECOND_DONE" }).waitFor();
  await matrix("second-completed", async () => {
    assert.match(await log.innerText(), /退出码 0/);
  });
  evidence.final = await f.request("thread/backgroundTasks/list");
  evidence.second = await f.request("thread/backgroundTasks/read", {
    taskId: f.second.id,
  });
  evidence.first = await f.request("thread/backgroundTasks/read", {
    taskId: f.first.id,
  });
  evidence.nativeAfter = await f.nativeAlive();
  evidence.calls = f.calls;
  evidence.nativeTrace = await f.trace();
  assert.equal(evidence.nativeAfter.pid, evidence.nativeBefore.pid);
  assert.equal(evidence.second.status, "succeeded");
  assert.equal(evidence.second.exitCode, 0);
  assert.deepEqual(
    f.calls
      .filter((c) => c.name === "background_cancel")
      .map((c) => [c.threadId, c.args.job_id]),
    [["executor", f.first.id]],
  );
  assert.equal(
    evidence.nativeTrace.filter((c) => c.method === "session/cancel").length,
    0,
  );
  await overview();
  await page.setViewportSize({ width: 390, height: 920 });
  await button("显示侧栏").click();
  await button("收起侧栏").click();
  assert(
    await page.evaluate(() => !document.activeElement?.closest(".sidebar")),
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  console.log(
    JSON.stringify({
      layouts: evidence.layouts.length,
      first: evidence.first.status,
      second: evidence.second.status,
      nativePid: evidence.nativeAfter.pid,
      cancelCalls: f.calls.filter((c) => c.name === "background_cancel"),
    }),
  );
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
  await f.close();
  await new Promise((r) => server.close(r));
}
