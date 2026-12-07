import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { createAgyStore } from "../../server/src/backends/agy/session-store.mjs";
import { createAgyGoals } from "../../server/src/backends/agy/goals.mjs";
import {
  connectIpc,
  workerLocation,
} from "../../server/src/backends/agy/worker-ipc.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";
import { writeNodeCli } from "../helpers/node-cli.mjs";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const version = "synthetic-1.5.25";
const output = resolve(process.env.AGY_GOAL_OUTPUT || ".cache/agy-w3/browser");
const root = await mkdtemp(join(tmpdir(), "agy-goal-browser-"));
const home = join(root, "home"),
  bin = join(root, "bin"),
  cwd = join(root, "workspace");
await Promise.all(
  [output, bin, cwd, join(home, ".gemini/antigravity-cli")].map((p) =>
    mkdir(p, { recursive: true }),
  ),
);
await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
await writeFile(
  join(home, ".gemini/antigravity-cli/settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
const model = createServer(async (req, res) => {
  for await (const chunk of req) void chunk;
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      input: 170,
      output: 15,
      cache: 30,
      thought: 5,
      text: "产物已核对\n<!-- GOAL_COMPLETE -->",
    }),
  );
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
await writeNodeCli(join(bin, "agy"), "tests/helpers/agy-budget-cli.mjs");
Object.assign(process.env, {
  PATH: bin + ":" + process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: root,
  GEMINI_BUDGET_FIXTURE_ROOT: root,
  GEMINI_BUDGET_FIXTURE_ENDPOINT: `http://127.0.0.1:${model.address().port}`,
  GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:0",
});
delete process.env.DBUS_SESSION_BUS_ADDRESS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
const config = readConfig({
  ...process.env,
  CLAUDEX_WEB_CONFIG_DIR: root,
  DEFAULT_CWD: cwd,
  HOST: "127.0.0.1",
  PORT: "0",
});
const settings = createBackendConfiguration(config);
for (const id of ["codex", "claude"])
  await settings.save({ id, type: id, enabled: false });
const backend = await settings.save({
  id: "agy",
  type: "agy",
  enabled: true,
  proxy: { mode: "off" },
});
// Seed known accounting and native-cleanup facts before the Worker takes write ownership.
const storage = createAgyStore(backend.stateDir, {
  ledgerPath: join(root, "conversation-manager/exchange.sqlite"),
  backend,
});
await storage.change((data) => {
  for (const id of ["budget", "retry", "cleanup", "missing", "unreported"])
    data.sessions[id] = {
      id,
      cwd,
      name: "目标交互验收 · " + id,
      createdAt: 1,
      updatedAt: 1,
      turns: [],
    };
});
const goals = createAgyGoals({ store: storage, emit: () => {} });
for (const id of ["budget", "retry", "cleanup", "missing", "unreported"])
  await goals.set({
    threadId: id,
    origin: "user",
    expectedRevision: 0,
    objective: "核对目标修订、预算和恢复状态，并记录验收结果。",
    tokenBudget: 1000,
  });
await storage.change((data) => {
  const limited = data.sessions.budget.goal;
  limited.tokensUsed = 1200;
  limited.status = "budgetLimited";
  limited.execution.state = "idle";
  data.goalUsageEntries["synthetic-browser-prior-call"] = {
    runtimeId: "agy:browser-fixture",
    nativeId: "synthetic-prior-native",
    step_index: 1,
    modelCallIdentity: "synthetic-browser-prior-call",
    goalId: limited.id,
    goalRevision: limited.revision,
    runId: "synthetic-browser-prior-run",
    generation: 1,
    raw: { input: 1170, output: 30, cache: 100, thought: 5 },
    tokens: 1200,
    source: "transcript",
    completeness: "ready",
    version: 1,
    bookedAt: 1,
  };
  const failed = data.sessions.retry.goal;
  failed.status = "blocked";
  failed.execution.state = "idle";
  failed.error = {
    code: "executionFailed",
    message: "上次执行连接中断，可以重试。",
    retryable: true,
  };
  const missing = data.sessions.missing;
  missing.goal.tokenBudget = null;
  missing.goal.tokensUsed = 355;
  missing.goal.usageStatus = "partial";
  missing.goalRuns = {
    missing: {
      goalId: missing.goal.id,
      goalRevision: missing.goal.revision,
      nativeBinding: missing.goal.nativeBinding,
      submittedAt: 1,
      settledAt: 2,
      requireUsage: true,
      bindings: { "isolated-missing-native": { start: 0 } },
    },
  };
  const cleanup = data.sessions.cleanup.goal;
  const unreported = data.sessions.unreported.goal;
  unreported.status = "paused";
  unreported.tokenBudget = null;
  unreported.usageStatus = "missing";
  unreported.execution.state = "idle";
  cleanup.status = "blocked";
  cleanup.execution.state = "idle";
  cleanup.error = {
    code: "nativeGoalCleanupRequired",
    message: "此会话仍有原生目标，需要先结束原生目标。",
    retryable: false,
  };
  data.sessions.cleanup.nativeGoalCleanupRequired = true;
});
await storage.close();
const auth = await authenticationFixture(root);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { version: "4.3.3", displayVersion: "4.3.3" },
});
let context, page;
const evidence = {
  version,
  realWorker: true,
  realCli: false,
  syntheticCli: true,
  realAccountUsed: false,
  realQuotaConsumed: 0,
  realModel: false,
  seededUsage: 1200,
  layouts: [],
  checks: [],
};
try {
  await app.start();
  const url = "https://127.0.0.1:" + app.server.address().port;
  context = await chromium.launchPersistentContext(join(root, "browser"), {
    headless: true,
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 1000 },
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return /^https?:$/.test(url.protocol) &&
      !["127.0.0.1", "localhost"].includes(url.hostname)
      ? route.abort("blockedbyclient")
      : route.continue();
  });
  await context.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
      httpOnly: true,
    },
  ]);
  await context.addInitScript(() => {
    if (!localStorage.getItem("cx-current"))
      localStorage.setItem("cx-current", "backend:agy:budget");
  });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(url);
  await page.getByRole("button", { name: "调整预算", exact: true }).waitFor();
  await page.getByText("budget@fixture.invalid", { exact: true }).waitFor();
  assert.match(await page.locator(".goal-summary").innerText(), /已用 1,200/);
  await page.screenshot({ path: join(output, "budget-limited-light.png") });
  for (const width of [1440, 390])
    for (const colorScheme of ["dark", "light"]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({ colorScheme });
      if (width === 390)
        await page
          .getByRole("button", { name: "显示侧栏", exact: true })
          .waitFor();
      await page.screenshot({
        path: join(output, `budget-limit-${colorScheme}-${width}.png`),
        animations: "disabled",
      });
    }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: "调整预算", exact: true }).click();
  await page.locator(".goal-editor-budget summary").click();
  await page
    .getByRole("spinbutton", { name: "Token 预算", exact: true })
    .fill("2000");
  await page.screenshot({
    path: join(output, "finite-budget-editor.png"),
    animations: "disabled",
  });
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page
    .locator(".goal-summary strong")
    .getByText("目标已完成", { exact: true })
    .waitFor();
  assert.match(await page.locator(".goal-summary").innerText(), /剩余 615/);
  await page.screenshot({
    path: join(output, "budget-raised-completed.png"),
    animations: "disabled",
  });
  evidence.checks.push(
    "finite budget resumes in production Worker; prior 1200 plus one 185-token invocation",
  );
  await page
    .locator(".goal-editor .document-editor-viewport:not([hidden])")
    .waitFor();
  const editor = page.locator(
    '.goal-editor [aria-label="目标"][contenteditable="true"]',
  );
  await editor.fill("当前页面的目标草稿，等待核对另一页面的更新。");
  const second = await context.newPage();
  await second.goto(url);
  await second.getByRole("button", { name: "编辑目标", exact: true }).click();
  await second
    .locator('.goal-editor [aria-label="目标"][contenteditable="true"]')
    .fill("另一页面已更新的目标，核对修订冲突。");
  await second.getByRole("button", { name: "保存", exact: true }).click();
  await page
    .locator(".goal-summary")
    .getByText("另一页面已更新的目标，核对修订冲突。", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page
    .getByText(/目标已在另一页面更新，草稿已保留，请核对当前目标后保存。/)
    .waitFor();
  assert.match(await editor.innerText(), /当前页面的目标草稿/);
  await page.screenshot({ path: join(output, "cas-draft-preserved.png") });
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page
    .locator(".goal-summary")
    .getByText("当前页面的目标草稿，等待核对另一页面的更新。", { exact: true })
    .waitFor();
  await second.close();
  evidence.checks.push(
    "two real pages CAS conflict preserves draft and deliberate retry succeeds",
  );
  const preferences = await context.newPage();
  await preferences.goto("chrome://settings/appearance");
  const zoom = preferences.locator("#zoomLevel");
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"])
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.emulateMedia({ colorScheme });
        await zoom.selectOption(String(scale));
        await page.reload();
        await page
          .getByRole("button", { name: "编辑目标", exact: true })
          .waitFor();
        if (!(await page.locator(".goal-editor").isVisible()))
          await page
            .getByRole("button", { name: "编辑目标", exact: true })
            .click();
        await page
          .locator(".goal-editor .document-editor-viewport:not([hidden])")
          .waitFor();
        const close = page.getByRole("button", {
          name: "收起对话详情",
          exact: true,
        });
        await close.waitFor();
        const metrics = await page.evaluate(() => ({
          width: innerWidth,
          height: innerHeight,
          dpr: devicePixelRatio,
          scroll: document.documentElement.scrollWidth,
          focus: document.activeElement?.tagName,
        }));
        assert.ok(
          Math.abs(metrics.dpr - scale) < 0.04,
          JSON.stringify({ scale, metrics }),
        );
        assert.ok(metrics.scroll <= metrics.width + 1, JSON.stringify(metrics));
        const bounds = await close.boundingBox();
        assert.ok(
          bounds.x >= 0 && bounds.x + bounds.width <= metrics.width + 1,
        );
        evidence.layouts.push({
          width,
          colorScheme,
          scale,
          metrics,
          close: bounds,
        });
        await page.screenshot({
          path: join(output, `goal-${colorScheme}-${width}-${scale}.png`),
          animations: "disabled",
        });
        await close.click();
        if (width === 390) {
          await page.screenshot({
            path: join(output, `summary-${colorScheme}-390-${scale}.png`),
            animations: "disabled",
          });
          await page
            .getByRole("button", { name: "显示侧栏", exact: true })
            .click();
          await page.screenshot({
            path: join(output, `sidebar-${colorScheme}-390-${scale}.png`),
            animations: "disabled",
          });
          await page
            .getByRole("button", { name: "收起侧栏", exact: true })
            .click();
          assert.equal(
            await page
              .locator("#project-sidebar")
              .evaluate((e) => e.contains(document.activeElement)),
            false,
          );
        }
        assert.equal(await page.locator(".goal-editor").count(), 0);
        assert.equal(
          await page.evaluate(() =>
            Boolean(document.activeElement?.closest(".goal-editor")),
          ),
          false,
        );
      }
  await zoom.selectOption("1");
  await preferences.close();
  await page.setViewportSize({ width: 1440, height: 1000 });
  for (const id of ["retry", "cleanup"]) {
    await page.evaluate(
      (id) => localStorage.setItem("cx-current", "backend:agy:" + id),
      id,
    );
    await page.reload();
    const button = page.getByRole("button", {
      name: id === "retry" ? "重试目标" : "查看原生目标",
      exact: true,
    });
    await button.waitFor();
    await page.screenshot({ path: join(output, id + "-dark.png") });
    await button.click();
    if (id === "retry") {
      await page
        .locator(".goal-summary strong")
        .getByText("目标已完成", { exact: true })
        .waitFor();
      evidence.checks.push(
        "finite budget execution retry completes with recorded usage",
      );
    } else {
      assert.equal(
        await page
          .getByRole("button", { name: "结束原生目标（待提供）", exact: true })
          .isDisabled(),
        true,
      );
      await page.screenshot({
        path: join(output, "native-cleanup-placeholder.png"),
      });
      evidence.checks.push("native cleanup placeholder explicit and disabled");
    }
  }
  await page.evaluate(() =>
    localStorage.setItem("cx-current", "backend:agy:missing"),
  );
  await page.reload();
  await page
    .locator(".goal-summary")
    .getByText(/用量日志缺少字段/)
    .waitFor();
  assert.match(await page.locator(".goal-summary").innerText(), /已用 355/);
  assert.match(
    await page.locator(".goal-summary").innerText(),
    /自动执行已停止/,
  );
  await page.screenshot({ path: join(output, "usage-partial-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.getByRole("button", { name: "显示侧栏", exact: true }).waitFor();
  await page
    .locator(".goal-summary")
    .getByText(/自动执行已停止/)
    .waitFor();
  await page.screenshot({
    path: join(output, "usage-partial-mobile-light.png"),
    animations: "disabled",
  });
  evidence.checks.push(
    "partial usage shows recorded tokens and automatic continuation wait reason",
  );
  await page.evaluate(() =>
    localStorage.setItem("cx-current", "backend:agy:unreported"),
  );
  await page.reload();
  await page
    .locator(".goal-summary")
    .getByText(/用量日志缺失/)
    .waitFor();
  assert.match(await page.locator(".goal-summary").innerText(), /已用 —/);
  assert.doesNotMatch(
    await page.locator(".goal-summary").innerText(),
    /已用 0/,
  );
  await page.screenshot({
    path: join(output, "unreported-usage.png"),
    animations: "disabled",
  });
  evidence.checks.push(
    "unreported invocation usage displays no fabricated zero",
  );
  evidence.passed = true;
  evidence.build = JSON.parse(await readFile("build-info.json", "utf8"));
  console.log(
    JSON.stringify({
      passed: true,
      output,
      layouts: evidence.layouts.length,
      checks: evidence.checks,
    }),
  );
} catch (error) {
  if (context) await page?.screenshot({ path: join(output, "failure.png") });
  throw error;
} finally {
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(evidence, null, 2),
  );
  await context?.close();
  await app.close();
  const peer = await connectIpc(workerLocation(backend.stateDir).socket).catch(
    () => null,
  );
  if (peer) {
    await peer.call("shutdown").catch(() => {});
    peer.close();
  }
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
  await rm(root, { recursive: true, force: true });
}
