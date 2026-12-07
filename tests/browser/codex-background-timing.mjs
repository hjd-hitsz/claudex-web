import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createBackgroundJobs } from "../../packages/background-terminal/background-jobs.mjs";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";
import { captureBackgroundTime } from "../helpers/background-time-evidence.mjs";

const output = resolve(".cache/background-timing/codex");
await mkdir(output, { recursive: true });
const root = await mkdtemp("/tmp/codex-bg-time-");
const jobs = await createBackgroundJobs({
  directory: join(root, "jobs"),
  readThread: async () => ({ cwd: root }),
});
const serve = createStaticHandler(resolve("client/dist"));
const server = createServer((req, res) => {
  if (serveDemoSession(req, res)) return;
  serve(req, res, new URL(req.url, "http://fixture").pathname);
});
server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const context = await chromium.launchPersistentContext(join(root, "browser"), {
  headless: true,
  executablePath: process.env.CHROME_PATH,
  args: ["--disable-gpu", "--no-sandbox"],
  viewport: { width: 1400, height: 920 },
});
const evidence = {
  runtime:
    "production Codex background-terminal job manager with a real shell process",
  browserTransport: "isolated protocol fixture seeded from the real job",
  timings: [],
};
try {
  const page = await context.newPage();
  const code =
    'console.log(JSON.stringify({event:"started",pid:process.pid,startedAt:Date.now()}));setTimeout(()=>process.exit(0),80000)';
  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  const { job } = await jobs.tool({
    name: "background_start",
    threadId: "legacy",
    callId: "timing-proof",
    args: {
      command: `exec ${quote(process.execPath)} -e ${quote(code)}`,
      title: "Codex 实际运行计时核对",
      check_after_ms: 120000,
    },
  });
  const task = { ...job, source: "managed" };
  const data = {
    colorMode: "system",
    codexItems: [
      {
        id: "request",
        type: "userMessage",
        turnId: "legacy-turn",
        content: [{ type: "text", text: "核对后台任务启动后的实际运行时长。" }],
      },
    ],
    backgroundSnapshots: { legacy: { tasks: [task] } },
  };
  await page.addInitScript({
    content: `(${backendFixture})(${JSON.stringify(data)});`,
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  const expand = page.getByRole("button", {
    name: "展开对话详情",
    exact: true,
  });
  if (await expand.isVisible()) await expand.click();
  await page
    .getByRole("region", { name: "后台终端", exact: true })
    .locator(".background-task-row")
    .waitFor();
  await captureBackgroundTime({
    page,
    task,
    backend: "codex",
    output,
    evidence,
    checkRunning: async () =>
      jobs
        .list("legacy")
        .some((j) => j.id === job.id && j.status === "running"),
  });
  const log = await jobs.read("legacy", job.id);
  const processStart = JSON.parse(log.output.trim());
  assert.equal(processStart.event, "started");
  assert.ok(
    processStart.startedAt >= job.startedAt &&
      processStart.startedAt - job.startedAt < 1000,
  );
  evidence.job = task;
  evidence.processStart = processStart;
  evidence.passed = true;
  console.log(
    JSON.stringify({
      passed: true,
      timings: evidence.timings,
      processStart,
      output,
    }),
  );
} finally {
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await jobs.close();
  await context.close();
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
}
