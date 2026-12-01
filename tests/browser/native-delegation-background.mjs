import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";
import { backgroundSidebarDom } from "../helpers/background-sidebar-dom.mjs";
import { shutdownBrowserClaudeWorker } from "../helpers/claude-worker-cleanup.mjs";
import {
  assignmentLabels,
  createNativeDelegationModels,
} from "../helpers/native-delegation-background-fixture.mjs";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const root = await mkdtemp(join(tmpdir(), "native-delegation-background-"));
const output = resolve(
  process.env.DELEGATION_BACKGROUND_OUTPUT ||
    ".cache/related-background/native-delegation",
);
const cwd = join(root, "workspace");
const codexHome = join(root, "codex-home");
const claudeHome = join(root, "claude-home");
await Promise.all(
  [cwd, codexHome, claudeHome, output].map((dir) =>
    mkdir(dir, { recursive: true }),
  ),
);
process.env.XDG_RUNTIME_DIR = root;
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
const codex = process.env.CODEX_EXECUTABLE || "codex";
const currentVersion = (binary) =>
  execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
const evidence = {
  version: { codex: currentVersion(codex), claude: currentVersion("claude") },
  modelCalls: [],
  modelRequests: [],
  directions: {},
};
const models = await createNativeDelegationModels(evidence);
const codexModel = "gpt-5.4";
const claudeModel = "fixture-claude";
const providerId = "background-fixture";
await writeFile(
  join(claudeHome, "settings.json"),
  JSON.stringify({ permissions: { allow: ["Bash"] } }),
);
await writeFile(
  join(codexHome, "config.toml"),
  `
model = "${codexModel}"
model_provider = "fixture"
[model_providers.fixture]
name = "Fixture"
base_url = "${models.codexUrl}"
wire_api = "responses"
requires_openai_auth = false
`,
);
const reserve = createServer();
reserve.listen(0, "127.0.0.1");
await once(reserve, "listening");
const upstream = "ws://127.0.0.1:" + reserve.address().port;
await new Promise((done) => reserve.close(done));
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: root,
  CODEX_HOME: codexHome,
  CLAUDE_CONFIG_DIR: claudeHome,
  CODEX_APP_SERVER_URL: upstream,
  DEFAULT_CWD: cwd,
  HOST: "127.0.0.1",
  PORT: "0",
});
const configuration = createBackendConfiguration(config);
await configuration.save({ id: "claude", type: "claude", enabled: true });
await configuration.save({
  id: "codex",
  type: "codex",
  enabled: true,
  backgroundTerminalEnabled: false,
});
await configuration.save({
  id: "agy",
  type: "agy",
  enabled: false,
  delegates: {
    codex: { enabled: true, model: codexModel },
    claude: { enabled: true, model: claudeModel, providerId },
  },
});
const native = spawn(codex, ["app-server", "--listen", upstream], {
  cwd,
  env: { ...process.env, CODEX_HOME: codexHome },
  stdio: ["ignore", "ignore", "pipe"],
});
let diagnostics = "";
native.stderr.on("data", (chunk) => {
  diagnostics = (diagnostics + chunk).slice(-8000);
});
const auth = await authenticationFixture(root);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { displayVersion: "fixture" },
});
let browser;
let socket;
let currentPage;
const requests = new Map();
const sourceTurns = new Map();
const list = "thread/backgroundTasks/list";
const read = "thread/backgroundTasks/read";
const cancel = "thread/backgroundTasks/cancel";
async function until(action, label) {
  for (const deadline = Date.now() + 25000; Date.now() < deadline;) {
    const value = await action();
    if (value) return value;
    await delay(100);
  }
  throw new Error(label);
}
function rpc(method, params = {}) {
  const id = randomUUID();
  const reply = Promise.withResolvers();
  const timer = setTimeout(() => {
    requests.delete(id);
    reply.reject(new Error(method + " timeout"));
  }, 12000);
  requests.set(id, { ...reply, timer });
  socket.send(JSON.stringify({ id, method, params }));
  return reply.promise;
}
const address = ({ id, threadId, executionThreadId }) => ({
  threadId,
  taskId: id,
  ...(executionThreadId && { executionThreadId }),
});
const key = (task) => JSON.stringify(address(task));

async function verify(origin, rootThread, url, target) {
  const report = (evidence.directions[origin + "-to-" + target] = {
    snapshots: [],
    operations: [],
  });
  const page = (currentPage = await browser.newPage());
  page.setDefaultTimeout(20000);
  await page.addInitScript(
    ({ origin, rootThread }) => {
      localStorage.setItem("cx-backend", JSON.stringify(origin));
      localStorage.setItem("cx-current", rootThread);
    },
    { origin, rootThread },
  );
  const pending = new Map();
  page.on("websocket", (websocket) => {
    websocket.on("framesent", ({ payload }) => {
      const { id, method, params } = JSON.parse(payload);
      if ([list, read, cancel].includes(method))
        pending.set(id, { method, params });
    });
    websocket.on("framereceived", ({ payload }) => {
      const packet = JSON.parse(payload);
      const request = pending.get(packet.id);
      if (!request) return;
      pending.delete(packet.id);
      if (request.method === list) {
        report.lastList = packet.result ?? packet.error;
        const signature = JSON.stringify(
          packet.result?.tasks?.map(key) ?? packet.error,
        );
        if (signature !== report.snapshots.at(-1)?.signature)
          report.snapshots.push({
            at: Date.now(),
            signature,
            ...packet.result,
            error: packet.error,
          });
      } else
        report.operations.push({
          at: Date.now(),
          ...request,
          result: packet.result,
          error: packet.error,
        });
    });
  });
  await page.goto(url);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("委派模式").waitFor();
  assert.equal(await button("委派模式").getAttribute("aria-pressed"), "true");
  const toggle = button("展开对话详情");
  if (await toggle.isVisible()) await toggle.click();
  const section = page.getByRole("region", { name: "后台终端", exact: true });
  const agents = page.getByRole("region", { name: "子代理", exact: true });
  const tasks = await until(
    () => report.lastList?.tasks?.length === 4 && report.lastList.tasks,
    "等待两个并行委派及各自子代理的四个原生终端",
  );
  await section.waitFor();
  await agents.waitFor();
  for (const label of Object.values(assignmentLabels)) {
    const group = tasks.filter((task) => task.owner.label === label);
    assert.equal(group.length, 2);
    assert.equal(group.filter((task) => task.owner.agentLabel).length, 1);
    assert.equal(group[0].threadId, group[1].threadId);
  }
  assert.equal(new Set(tasks.map(key)).size, 4);
  assert.equal(new Set(tasks.map(({ title }) => title)).size, 1);
  if (target === "codex")
    assert.equal(new Set(tasks.map(({ id }) => id)).size, 1);
  const listTasks = () =>
    rpc(list, { threadId: rootThread, includeRelated: true });
  const executionIds = [...new Set(tasks.map(({ threadId }) => threadId))];
  const ended = await until(async () => {
    const threads = await Promise.all(
      executionIds.map((threadId) =>
        rpc("thread/read", { threadId, includeTurns: true }),
      ),
    );
    const states = threads.map(({ thread }) => ({
      id: thread.id,
      turns: thread.turns?.map(({ id, status }) => ({ id, status })),
    }));
    return (
      states.every(
        ({ turns }) =>
          turns?.length && turns.every(({ status }) => status === "completed"),
      ) && states
    );
  }, "等待两个委派执行轮次结束");
  await until(
    () => sourceTurns.get(rootThread)?.status === "completed",
    "等待发起轮次结束",
  );
  const afterTurns = await listTasks();
  assert.deepEqual(new Set(afterTurns.tasks.map(key)), new Set(tasks.map(key)));
  report.turnsEndedWhileRunning = {
    at: Date.now(),
    source: sourceTurns.get(rootThread),
    executors: ended,
    tasks: afterTurns.tasks,
  };
  await section.getByText("4 个运行中", { exact: true }).waitFor();
  report.desktop = await backgroundSidebarDom(page);
  await page.screenshot({ path: join(output, origin + "-desktop.png") });
  await page.setViewportSize({ width: 390, height: 920 });
  if (await toggle.isVisible()) await toggle.click();
  await section.getByText("4 个运行中", { exact: true }).waitFor();
  report.mobile = await backgroundSidebarDom(page);
  assert.equal(report.mobile.viewport.width, 390);
  assert.equal(report.mobile.siblingSections, true);
  assert.equal(report.mobile.terminalsInAgentSection, 0);
  assert.equal(report.mobile.agentsInTerminalSection, 0);
  assert.equal(report.mobile.rows.length, 4);
  assert.equal(report.mobile.agentRows.length, 2);
  const delegationHeadings = report.mobile.headings.filter(
    ({ kind }) => kind === "委派会话",
  );
  assert.equal(delegationHeadings.length, 2);
  assert.ok(
    delegationHeadings.every(({ detailsButton }) => detailsButton === null),
  );
  assert(
    [...report.mobile.headings, ...report.mobile.agentRows].every(
      ({ ellipsis, lines, scrollable, noWrap }) =>
        ellipsis && lines === 1 && !scrollable && noWrap,
    ),
  );
  await page.screenshot({ path: join(output, origin + "-mobile.png") });
  await page.setViewportSize({ width: 1400, height: 920 });
  await agents
    .getByRole("button", { name: new RegExp(assignmentLabels.A) })
    .click();
  await page.locator(".subagent-conversation[data-delegated]").waitFor();
  report.delegationDetailsOpenedFromAgentSection = true;
  await button("返回概览").click();
  const rowFor = (task) => {
    const group = section.getByRole("group", {
      name: "委派会话 " + task.owner.label,
      exact: true,
    });
    return (
      task.owner.agentLabel
        ? group.getByRole("group", {
            name: "子代理 " + task.owner.agentLabel,
            exact: true,
          })
        : group
    ).locator(":scope > ul > li");
  };
  const shell =
    target === "codex" ? /CODEX_PID=(\d+)/ : /CLAUDE_[AB]_(?:ROOT|CHILD)/;
  const markers = new Map();
  for (const task of tasks) {
    await rowFor(task).locator(".background-task-select").click();
    const panel = page.getByRole("region", { name: "后台终端输出" });
    await panel
      .locator("pre")
      .filter({ hasText: shell })
      .waitFor({ timeout: 8000 });
    const output = await panel.locator("pre").innerText();
    const marker = shell.exec(output);
    markers.set(key(task), target === "codex" ? marker[1] : marker[0]);
    await button("返回概览").click();
  }
  assert.equal(new Set(markers.values()).size, 4);
  report.readMarkers = Object.fromEntries(markers);
  const stopped = tasks.find(
    (task) => task.owner.label === assignmentLabels.A && task.owner.agentLabel,
  );
  await rowFor(stopped)
    .getByRole("button", { name: /^停止 / })
    .click();
  await section.getByText("3 个运行中", { exact: true }).waitFor();
  const remaining = tasks.filter((task) => key(task) !== key(stopped));
  const afterStop = await listTasks();
  assert.deepEqual(
    new Set(afterStop.tasks.map(key)),
    new Set(remaining.map(key)),
  );
  assert.deepEqual(
    report.operations.findLast(({ method }) => method === cancel)?.params,
    { backendId: origin, ...address(stopped) },
  );
  report.isolatedStop = { stopped, remaining: afterStop.tasks };
  await page.screenshot({ path: join(output, origin + "-after-stop.png") });
  for (const task of remaining)
    await writeFile(join(cwd, "release-" + markers.get(key(task))), "");
  await section.waitFor({ state: "detached" });
  assert.equal((await listTasks()).tasks.length, 0);
  for (const label of Object.values(assignmentLabels)) {
    await agents.getByRole("button", { name: new RegExp(label) }).waitFor();
  }
  report.naturalExit = {
    at: Date.now(),
    ...(await backgroundSidebarDom(page)),
  };
  assert.equal(report.naturalExit.composerCounter, undefined);
  assert.equal(report.naturalExit.rows.length, 0);
  assert.equal(report.naturalExit.agentRows.length, 2);
  await page.screenshot({ path: join(output, origin + "-after-exit.png") });
  await page.close();
  currentPage = null;
  console.log(
    JSON.stringify({
      direction: origin + " → " + target,
      tasks: tasks.length,
      stopped: 1,
      naturallyExited: remaining.length,
    }),
  );
}

try {
  await until(
    () =>
      fetch(upstream.replace("ws:", "http:") + "/readyz").then(
        (response) => response.ok,
        () => false,
      ),
    "Codex app-server 尚未就绪",
  );
  await app.start();
  const url = "https://127.0.0.1:" + app.server.address().port;
  socket = new WebSocket(url.replace("https:", "wss:") + "/rpc", {
    origin: url,
    rejectUnauthorized: false,
    headers: { Cookie: auth.cookie },
  });
  let ready;
  socket.on("message", (raw) => {
    const { method, params, id, result, error } = JSON.parse(raw);
    if (method === "lan/state") ready = params.backends;
    if (method === "turn/completed")
      sourceTurns.set(params.threadId, {
        id: params.turn.id,
        status: params.turn.status,
        error: params.turn.error,
        at: Date.now(),
      });
    const request = requests.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    requests.delete(id);
    if (error) request.reject(new Error(error.message));
    else request.resolve(result);
  });
  await once(socket, "open");
  await until(
    () =>
      ["codex", "claude"].every((id) =>
        ready?.some((b) => b.id === id && b.ready),
      ),
    "双后端未就绪",
  );
  await rpc("lan/providers/save", {
    id: providerId,
    backendId: "claude",
    name: "本地夹具",
    baseUrl: models.claudeUrl,
    apiKey: "fixture",
    models: [claudeModel],
    protocol: "messages_compatible",
  });
  browser = await chromium.launchPersistentContext(join(root, "browser"), {
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
    ignoreHTTPSErrors: true,
    viewport: { width: 1400, height: 920 },
    colorScheme: "light",
  });
  await browser.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
      httpOnly: true,
    },
  ]);
  for (const origin of ["codex", "claude"]) {
    const model = origin === "codex" ? codexModel : claudeModel;
    const provider = origin === "claude" ? { providerId } : {};
    const { thread } = await rpc("thread/start", {
      backendId: origin,
      cwd,
      model,
      delegationMode: true,
      ...provider,
      ...(origin === "codex" && {
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      }),
    });
    assert.equal(thread.delegationMode, true);
    const turn = await rpc("turn/start", {
      threadId: thread.id,
      model,
      ...provider,
      input: [{ type: "text", text: models.sourceMarker }],
    });
    await until(() => sourceTurns.get(thread.id), "等待发起端完成派单");
    evidence.directions[origin + "-start"] = {
      threadId: thread.id,
      ...turn,
      completion: sourceTurns.get(thread.id),
    };
    assert.equal(sourceTurns.get(thread.id).status, "completed");
    await verify(
      origin,
      thread.id,
      url,
      origin === "codex" ? "claude" : "codex",
    );
  }
  evidence.passed = true;
} catch (error) {
  evidence.failure = error.message;
  console.error(diagnostics);
  await currentPage
    ?.screenshot({ path: join(output, "failure.png") })
    .catch(() => {});
  throw error;
} finally {
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  for (const marker of ["A_ROOT", "A_CHILD", "B_ROOT", "B_CHILD"])
    await writeFile(join(cwd, "release-CLAUDE_" + marker), "");
  if (!evidence.passed && socket?.readyState === WebSocket.OPEN)
    for (const origin of ["codex", "claude"]) {
      const start = evidence.directions[origin + "-start"];
      if (!start) continue;
      const { items } = await rpc("lan/delegation/tasks", {
        threadId: start.threadId,
      });
      for (const { delegation } of items)
        await rpc("lan/delegation/cancel", {
          threadId: start.threadId,
          taskId: delegation.taskId,
        }).catch(() => {});
    }
  socket?.close();
  await browser?.close();
  await app.close();
  try {
    await shutdownBrowserClaudeWorker(config);
  } finally {
    if (native.exitCode === null) {
      native.kill();
      await once(native, "exit");
    }
    await models.close();
    await rm(root, { recursive: true, force: true });
  }
}
