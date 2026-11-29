import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { createAcpClient } from "../../server/src/backends/agy/acp-client.mjs";
import { readAgyCheckpoint } from "../../server/src/backends/agy/tmp_function/compaction-checkpoint.mjs";
import {
  connectIpc,
  workerLocation,
} from "../../server/src/backends/agy/worker-ipc.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";
import { resourceTarget } from "../../shared/backend-identity.mjs";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const executable =
  process.env.AGY_EXECUTABLE ||
  execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
const version = execFileSync(executable, ["--version"], {
  encoding: "utf8",
}).trim();
const output = resolve(
  process.env.AGY_METADATA_OUTPUT || ".cache/agy-history-metadata/browser",
);
const root = await mkdtemp(join(tmpdir(), "claudex-agy-history-metadata-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
const bin = join(root, "bin");
const profile = join(home, ".gemini", "antigravity-cli");
await Promise.all(
  [output, cwd, bin, profile].map((path) => mkdir(path, { recursive: true })),
);
await writeFile(
  join(profile, "settings.json"),
  JSON.stringify({
    modelProvider: "gemini",
    auth: { type: "gemini-api-key" },
  }),
);
await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
await symlink(executable, join(bin, "agy"));
const toolFile = join(cwd, "fixture-reading.txt");
const toolText = "隔离文件正文，用于核对原生工具结果。";
await writeFile(toolFile, toolText);
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: root,
  PATH: bin + ":" + process.env.PATH,
  GEMINI_API_KEY: "isolated-agy-metadata",
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
});
delete process.env.DBUS_SESSION_BUS_ADDRESS;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const prompts = [];
const manualSummary = "隔离会话已生成续接摘要。";
const manualFollowup = "请继续处理手动整理检查点。";
const highUsage = "记录本轮高占用量。";
const automaticFollowup = "请在自动整理后继续核对。";
const automaticSummary = "由原生 agy 自动整理的隔离摘要。";
const toolMarker = "AGY_NATIVE_METADATA_TOOL";
const model = createServer(async (req, res) => {
  if (req.method === "GET") return res.end('{"models":[]}');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const {
    contents,
    systemInstruction,
    tools = [],
  } = JSON.parse(Buffer.concat(chunks));
  const title = JSON.stringify(systemInstruction).includes(
    "conversation title generator",
  );
  const input = contents
    .at(-1)
    .parts.map(({ text }) => text)
    .join("\n");
  const inputParts = JSON.stringify(contents);
  const summary = input.includes(
    "Create a continuation checkpoint from these records.",
  );
  const nativeSummary = !title && input.includes("resume work efficiently");
  const marker = [manualFollowup, highUsage, automaticFollowup, toolMarker]
    .filter((value) => inputParts.includes(value))
    .sort((a, b) => inputParts.lastIndexOf(b) - inputParts.lastIndexOf(a))[0];
  const toolReturned = contents.some(({ parts }) =>
    parts.some(({ functionResponse }) => functionResponse),
  );
  const toolScenario = marker === toolMarker;
  if (nativeSummary) evidence.nativeSummaryRequests++;
  if (!title && !summary && marker === manualFollowup)
    evidence.manualSummaryInjected = inputParts.includes(manualSummary);
  if (!title && !nativeSummary && marker === automaticFollowup)
    evidence.automaticSummaryInjected = inputParts.includes(automaticSummary);
  const readTool = tools
    .flatMap(({ functionDeclarations }) => functionDeclarations || [])
    .find(({ name }) => name === "view_file" || name === "read_file");
  const properties = Object.keys(
    readTool?.parameters?.properties ||
      readTool?.parametersJsonSchema?.properties ||
      {},
  );
  if (toolScenario && !toolReturned)
    evidence.readTool = {
      name: readTool?.name,
      properties,
    };
  if (!title) prompts.push(input);
  const text = title
    ? input.includes("保留会话")
      ? "保留会话"
      : "验收目标"
    : summary
      ? JSON.stringify({ summary: manualSummary })
      : nativeSummary
        ? automaticSummary
        : toolScenario && toolReturned
          ? "原生工具读取回合已结束。"
          : marker === manualFollowup
            ? "已在手动检查点后继续。"
            : marker === highUsage
              ? "已记录高占用量。"
              : marker === automaticFollowup
                ? "已在原生自动检查点后继续。"
                : input.includes("保留会话")
                  ? "对照记录完整。"
                  : "目标记录已保存。";
  const parts =
    toolScenario && !title && !summary && !toolReturned && readTool
      ? [
          {
            functionCall: {
              name: readTool.name,
              args: {
                [properties.find((name) => /path$/i.test(name)) ??
                (readTool.name === "read_file" ? "Path" : "AbsolutePath")]:
                  toolFile,
              },
            },
          },
        ]
      : [{ text }];
  const reportedPromptTokens =
    !title && !nativeSummary && marker === highUsage ? 400000 : 120;
  const body = JSON.stringify({
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
    usageMetadata: {
      promptTokenCount: reportedPromptTokens,
      candidatesTokenCount: 16,
      totalTokenCount: reportedPromptTokens + 16,
    },
  });
  if (req.url.includes("streamGenerateContent"))
    return res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end("data: " + body + "\n\n");
  return res.writeHead(200, { "content-type": "application/json" }).end(body);
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:" + model.address().port;
const config = readConfig({
  ...process.env,
  CLAUDEX_WEB_CONFIG_DIR: root,
  CODEX_HOME: join(root, "codex"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  DEFAULT_CWD: cwd,
  HOST: "127.0.0.1",
  PORT: "0",
});
const settings = createBackendConfiguration(config);
for (const id of ["codex", "claude", "agy"])
  await settings.save({
    id,
    type: id,
    enabled: id === "agy",
    ...(id === "agy" && { executable, proxy: { mode: "off" } }),
  });

const auth = await authenticationFixture(root);
const socket = workerLocation(join(root, "backends", "agy")).socket;
const state = async () =>
  JSON.parse(
    await readFile(join(root, "backends", "agy", "state.json"), "utf8"),
  );
const evidence = {
  version,
  prompts,
  operations: [],
  native: {},
  cli: {},
  cliAfterAcp: {},
  storage: {},
  layout: [],
  restarts: [],
  failures: [],
  nativeSummaryRequests: 0,
};
let app, context, page, port, faultWorker, forkLock, forkLockError;
let rejectForkTitle = false;

async function launchBridge() {
  app = createWebApplication({
    config: { ...config, port: port || 0 },
    tls: auth.tls,
    authentication: await createAuthentication(config),
    version: { version: "4.2.3", displayVersion: "4.2.3" },
  });
  await app.start();
  port = app.server.address().port;
}

async function stopWorker() {
  const peer = await connectIpc(socket);
  try {
    const snapshot = await peer.call("state");
    const closed = once(peer.socket, "close");
    const deadline = Date.now() + 30000;
    for (;;) {
      try {
        await peer.call("shutdown");
        break;
      } catch (error) {
        if (
          Date.now() >= deadline ||
          !error.message.includes("仍有执行中的会话或委派任务")
        )
          throw error;
        await delay(200);
      }
    }
    await closed;
    while (Date.now() < deadline) {
      try {
        process.kill(snapshot.params.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") return snapshot.params.pid;
        throw error;
      }
      await delay(100);
    }
    throw new Error("隔离 agy Worker 未退出");
  } finally {
    peer.close();
  }
}

async function workerRpc(method, params) {
  const peer = await connectIpc(socket);
  try {
    return await peer.call("rpc", { method, params });
  } finally {
    peer.close();
  }
}

async function recycleWorker({ prepare } = {}) {
  await page.goto("about:blank");
  await app.close();
  app = undefined;
  const oldPid = await stopWorker();
  const preparedPid = await prepare?.();
  await launchBridge();
  const worker = await connectIpc(socket);
  try {
    const { params } = await worker.call("state");
    assert.equal(params.ready, true, params.error);
    assert.notEqual(params.pid, oldPid);
    if (preparedPid) assert.equal(params.pid, preparedPid);
    evidence.restarts.push({ oldPid, newPid: params.pid, ready: params.ready });
  } finally {
    worker.close();
  }
  await page.goto(`https://127.0.0.1:${port}`);
}

async function launchReadbackFault(annotation, title) {
  const log = join(output, "readback-worker.log");
  const child = spawn(
    process.execPath,
    [
      "--import",
      fileURLToPath(
        new URL("../helpers/agy-history-readback-fault.mjs", import.meta.url),
      ),
      fileURLToPath(
        new URL(
          "../../server/src/backends/agy/worker-server.mjs",
          import.meta.url,
        ),
      ),
      socket,
      join(root, "backends", "agy", "worker-options.json"),
    ],
    {
      env: {
        ...process.env,
        AGY_HISTORY_READBACK_FILE: annotation,
        AGY_HISTORY_READBACK_TITLE: title,
      },
    },
  );
  faultWorker = child;
  const messages = [];
  child.stdout.on("data", (value) => messages.push(value));
  child.stderr.on("data", (value) => messages.push(value));
  child.once("close", () => {
    writeFile(log, Buffer.concat(messages)).catch(() => {});
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error("回读故障 Worker 提前退出");
    const peer = await connectIpc(socket).catch(() => null);
    if (peer) {
      try {
        const { params } = await peer.call("state");
        assert.equal(
          params.pid,
          child.pid,
          "浏览器必须连接启用了回读故障的 Worker",
        );
        return child.pid;
      } finally {
        peer.close();
      }
    }
    await delay(50);
  }
  throw new Error("回读故障 Worker 未进入监听");
}

async function interruptArchive(threadId) {
  const child = fork(
    new URL("../helpers/agy-history-crash-child.mjs", import.meta.url),
    [
      profile,
      join(root, "backends", "agy"),
      "thread/archive",
      "before-save",
      threadId,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exit = once(child, "exit");
  try {
    const [message] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10000) }),
      exit.then(([code, signal]) => {
        throw new Error("故障子进程提前退出：" + (signal || code));
      }),
    ]);
    assert.deepEqual(message, { point: "before-save" });
    child.kill("SIGKILL");
    assert.deepEqual(await exit, [null, "SIGKILL"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exit;
  }
}

const cliList = () =>
  execFileSync(executable, ["conversations", "list", "--limit", "0"], {
    cwd,
    encoding: "utf8",
    timeout: 12000,
  });
async function nativeList(label, subjects = []) {
  const cli = cliList();
  evidence.cli[label] = cli;
  console.log(`agy conversations list --limit 0 [${label}]\n${cli.trimEnd()}`);
  evidence.storage[label] = Object.fromEntries(
    await Promise.all(
      subjects.map(async (id) => [
        id,
        {
          summary: status(id),
          live: await stat(liveDb(id)).then(
            () => true,
            (error) => {
              if (error.code === "ENOENT") return false;
              throw error;
            },
          ),
          archived: await stat(parkedDb(id)).then(
            () => true,
            (error) => {
              if (error.code === "ENOENT") return false;
              throw error;
            },
          ),
        },
      ]),
    ),
  );
  const client = createAcpClient({
    executable,
    cwd,
    agent: "default",
    proxy: { mode: "off" },
  });
  try {
    const init = await client.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo.version, version);
    const { sessions } = await client.call("session/list", { cwd });
    evidence.native[label] = sessions;
    console.log(
      `ACP session/list [${label}] ${JSON.stringify(sessions.map(({ sessionId, title }) => ({ sessionId, title })))}`,
    );
    return sessions;
  } finally {
    client.close();
    await client.exited;
    evidence.cliAfterAcp[label] = cliList();
    if (evidence.cliAfterAcp[label] !== cli)
      console.log(
        `agy conversations list --limit 0 [${label}，ACP 回读后]\n${evidence.cliAfterAcp[label].trimEnd()}`,
      );
  }
}

const liveDb = (id) => join(profile, "conversations", id + ".db");
const parkedDb = (id) =>
  join(profile, ".claudex-history", "archived", id + ".db");
const status = (id) => {
  const database = new DatabaseSync(
    join(profile, "conversation_summaries.db"),
    { readOnly: true },
  );
  try {
    database.exec("PRAGMA busy_timeout = 3000");
    return database
      .prepare(
        "SELECT title, preview FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(id);
  } finally {
    database.close();
  }
};
const hash = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
const absent = (file) => assert.rejects(readFile(file), { code: "ENOENT" });
const annotationFile = (id) => join(profile, "annotations", id + ".pbtxt");
const transactions = join(profile, ".claudex-history", "transactions");

async function run() {
  await launchBridge();
  const url = "https://127.0.0.1:" + port;
  context = await chromium.launchPersistentContext(join(root, "browser"), {
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
    ignoreHTTPSErrors: true,
    viewport: { width: 1400, height: 920 },
    colorScheme: "light",
  });
  await context.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
      httpOnly: true,
    },
  ]);
  await context.routeWebSocket("**/*", (socket) => {
    const upstream = socket.connectToServer();
    let forkRequest;
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
      if (rejectForkTitle && packet.method === "thread/fork")
        forkRequest = packet.id;
      upstream.send(message);
    });
    upstream.onMessage(async (message) => {
      const packet = JSON.parse(message);
      if (
        forkRequest !== undefined &&
        packet.id === forkRequest &&
        packet.result?.thread
      ) {
        try {
          const branch = resourceTarget(
            packet.result.thread.id,
            "agy",
          ).nativeId;
          const nativeId = (await state()).sessions[branch].nativeId;
          forkLock = new DatabaseSync(liveDb(nativeId));
          forkLock.exec("BEGIN IMMEDIATE");
        } catch (error) {
          forkLockError = error;
          forkLock?.close();
          forkLock = undefined;
        }
        forkRequest = undefined;
        rejectForkTitle = false;
      }
      socket.send(message);
    });
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  const screenshot = (name) =>
    page.screenshot({
      path: join(output, name + ".png"),
      animations: "disabled",
    });
  page.on("websocket", (ws) => {
    const requests = new Set();
    for (const direction of ["framesent", "framereceived"]) {
      ws.on(direction, ({ payload }) => {
        if (typeof payload !== "string") return;
        const packet = JSON.parse(payload);
        const history =
          /^thread\/(?:name\/|archiv|unarchiv|delet|fork|compact)/.test(
            packet.method || "",
          );
        if (history && direction === "framesent") requests.add(packet.id);
        if (
          history ||
          (direction === "framereceived" && requests.has(packet.id))
        )
          evidence.operations.push({ direction, ...packet });
      });
    }
  });
  await page.goto(url);
  const button = (name, surface = page) =>
    surface.getByRole("button", { name, exact: true });
  const sidebar = page.locator("#project-sidebar");
  const appearance = await context.newPage();
  await appearance.goto("chrome://settings/appearance");
  const zoom = appearance.locator("#zoomLevel");
  const light = () => page.emulateMedia({ colorScheme: "light" });
  async function captureStates(name, showSidebar = false) {
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      for (const scale of [1, 2]) {
        await zoom.selectOption(String(scale));
        await page.waitForFunction(
          (scale) => Math.abs(devicePixelRatio - scale) < 0.02,
          scale,
        );
        if (
          showSidebar &&
          (await button("显示侧栏").isVisible()) &&
          !(await sidebar.evaluate((element) =>
            element.classList.contains("mobile-open"),
          ))
        )
          await button("显示侧栏").click();
        await screenshot(`${name}-${theme}-${scale * 100}`);
        if (
          showSidebar &&
          (await sidebar.evaluate((element) =>
            element.classList.contains("mobile-open"),
          ))
        )
          await button("收起侧栏", sidebar).click();
      }
    }
    await zoom.selectOption("1");
    await light();
  }
  const title = (name) =>
    sidebar.locator(".thread-row").getByText(name, { exact: true });
  const hover = async (name) => {
    const group = sidebar.getByRole("button", { name: /^workspace/ });
    await title(name).or(group).first().waitFor();
    if (!(await title(name).isVisible())) {
      await group.click();
    }
    await title(name).hover();
  };
  async function send(message, answer) {
    await page
      .getByRole("textbox", { name: "消息", exact: true })
      .fill(message);
    await button("发送消息").click();
    await page.getByText(answer, { exact: true }).waitFor();
    await button("停止任务").waitFor({ state: "hidden" });
  }
  const menu = async (name) => {
    await hover(name);
    await button("管理对话 " + name, sidebar).click();
  };
  const rename = async (before, after) => {
    await menu(before);
    await button("重命名").click();
    await page.getByLabel("对话名称").fill(after);
    await button("保存").click();
    await title(after).waitFor();
  };
  const errorBanner = page.locator(".error-banner");
  async function captureError(pattern, name, dismiss = true) {
    await errorBanner.getByText(pattern).waitFor();
    const error = await errorBanner.innerText();
    evidence.failures.push({ stage: name, error });
    console.log(`网页错误 [${name}] ${error}`);
    await captureStates(name);
    if (dismiss) await button("关闭错误提示", errorBanner).click();
  }
  await page.getByRole("heading", { name: /今天想完成什么/ }).waitFor();
  await send("这是保留会话，用于校验其他历史。", "对照记录完整。");
  const [control] = Object.values((await state()).sessions);
  const controlName = "保留对照历史";
  await rename(control.name || "新对话", controlName);
  async function verifyToolAndCompaction() {
    await page.setViewportSize({ width: 1400, height: 920 });
    await hover(controlName);
    await title(controlName).click();
    await send(toolMarker + " 请读取隔离文件。", "原生工具读取回合已结束。");
    const savedControl = (await state()).sessions[control.id];
    const tool = savedControl.turns
      .at(-1)
      .items.find(({ type }) => type === "mcpToolCall");
    assert(tool, "实际 agy 未生成工具记录");
    evidence.toolResult = {
      status: tool.status,
      resultStatus: tool.resultStatus,
      tool: tool.tool,
      result: tool.result,
    };
    assert.equal(tool.status, "completed", JSON.stringify(evidence.toolResult));
    assert(
      JSON.stringify(tool.result).includes(toolText),
      JSON.stringify(evidence.toolResult),
    );
    const work = page.locator(".process-history > summary").last();
    if (!(await work.evaluate((summary) => summary.parentElement.open)))
      await work.click();
    const activity = page
      .locator("button.activity-summary")
      .filter({ hasText: /File|读取文件|fixture-reading|view_file|read_file/ })
      .last();
    await activity.click();
    await page.locator(".activity-body").last().waitFor();
    await captureStates("tool-result");
    console.log("真实 ACP 工具项", JSON.stringify(evidence.toolResult));

    const input = page.getByRole("textbox", { name: "消息", exact: true });
    await input.fill("/compact");
    await input.press("Control+Enter");
    await page
      .locator(
        ".compaction-status:is(.completed,.failed,.interrupted,.unconfirmed)",
      )
      .waitFor({ timeout: 30000 });
    const after = (await state()).sessions[control.id];
    const completed = after.turns.at(-1);
    evidence.manualCompaction = {
      record: completed.compaction,
      webId: after.id,
      nativeId: after.nativeId,
      previousNativeId: after.previousNativeId,
      checkpoint: after.contextCheckpoint,
    };
    console.log("真实 ACP 手动整理", JSON.stringify(evidence.manualCompaction));
    assert.equal(
      completed.compaction.status,
      "completed",
      completed.compaction.error,
    );
    assert.equal(after.id, control.id);
    assert.equal(after.previousNativeId, savedControl.nativeId);
    assert.notEqual(after.nativeId, savedControl.nativeId);
    assert.deepEqual(after.turns.slice(0, -1), savedControl.turns);
    assert.deepEqual(after.contextCheckpoint, {
      summary: manualSummary,
      throughTurnId: savedControl.turns.at(-1).id,
      pending: true,
    });
    await stat(liveDb(after.nativeId));
    await stat(liveDb(savedControl.nativeId));
    assert.match(completed.compaction.roleWarning, /原生会话摘要缺少角色名称/);
    await page.getByText("创建续接会话时角色未确认", { exact: true }).waitFor();
    await page.getByText("整理后用量将在下一轮更新", { exact: true }).waitFor();
    await page
      .locator(".context-compaction-count")
      .filter({ hasText: "压缩 1 次" })
      .waitFor();
    await captureStates("manual-compaction-completed");
    await input.fill(manualFollowup);
    assert(await input.isEditable());
    assert(await button("发送消息").isEnabled());
    await captureStates("role-unconfirmed");
    await send(manualFollowup, "已在手动检查点后继续。");
    const continued = (await state()).sessions[control.id];
    assert.equal(continued.nativeId, after.nativeId);
    assert.equal(continued.turns.at(-1).status, "completed");
    assert.equal(continued.contextCheckpoint.pending, false);
    assert.equal(evidence.manualSummaryInjected, true);
    evidence.manualCompaction.followupCompleted = true;
    evidence.manualCompaction.checkpointConsumed = true;
    const workerLog = await readFile(
      join(root, "backends/agy/worker.log"),
      "utf8",
    );
    evidence.manualCompaction.roleDiagnostics = workerLog
      .split("\n")
      .filter(
        (line) => line.includes("角色未确认") && line.includes(after.nativeId),
      );
    assert(evidence.manualCompaction.roleDiagnostics.length > 0);
    console.log(
      "真实 ACP 续接已发送，检查点已注入",
      JSON.stringify(evidence.manualCompaction),
    );

    if (process.env.AGY_METADATA_AUTO_COMPACTION !== "1") return;
    const before = readAgyCheckpoint(after.nativeId, profile);
    assert.equal(before.status, "empty");
    await send(highUsage, "已记录高占用量。");
    await page.getByText(/上下文 400K \/ 1M/).waitFor();
    await send(automaticFollowup, "已在原生自动检查点后继续。");
    const automatic = (await state()).sessions[control.id];
    evidence.automaticCompaction = {
      record: automatic.turns.at(-1).compaction,
      checkpointBefore: before,
      checkpointAfter: readAgyCheckpoint(after.nativeId, profile),
      count: automatic.turns.filter(
        ({ compaction }) => compaction?.status === "completed",
      ).length,
      nativeSummaryRequests: evidence.nativeSummaryRequests,
      automaticSummaryInjected: evidence.automaticSummaryInjected,
    };
    console.log(
      "真实 agy 自动整理",
      JSON.stringify(evidence.automaticCompaction),
    );
    assert.equal(automatic.nativeId, after.nativeId);
    assert.equal(evidence.nativeSummaryRequests, 1);
    assert.equal(evidence.automaticSummaryInjected, true);
    assert.equal(evidence.automaticCompaction.checkpointAfter.status, "found");
    assert.equal(evidence.automaticCompaction.record?.status, "completed");
    assert.equal(evidence.automaticCompaction.record.source, "automatic");
    assert.equal(evidence.automaticCompaction.count, 2);
    await page.getByText("已自动整理上下文", { exact: true }).waitFor();
    await page
      .locator(".context-compaction-count")
      .filter({ hasText: "压缩 2 次" })
      .waitFor();
    await captureStates("automatic-compaction-completed");
  }
  if (process.env.AGY_METADATA_CONTENT_ONLY === "1") {
    await verifyToolAndCompaction();
    return;
  }
  await sidebar.getByRole("button", { name: /^新对话/ }).click();
  await send("这是待改名、归档和删除的隔离会话。", "目标记录已保存。");
  const target = Object.values((await state()).sessions).find(
    ({ id }) => id !== control.id,
  );
  assert(target.nativeId);
  assert(control.nativeId);
  const ids = [control.nativeId, target.nativeId];
  const snapshot = async (label, wanted, also = []) => {
    const subjects = [...ids, ...also];
    const sessions = await nativeList(label, subjects);
    for (const id of subjects) {
      const expected = wanted.includes(id);
      assert.equal(
        sessions.some(({ sessionId }) => sessionId === id),
        expected,
        label + " ACP " + id,
      );
      const cli = evidence.cli[label];
      if (cli.includes(id) !== expected)
        evidence.failures.push({ stage: label, source: "CLI", id, expected });
      const nativeTitle = sessions.find(
        ({ sessionId }) => sessionId === id,
      )?.title;
      const cliLine = evidence.cliAfterAcp[label]
        .split("\n")
        .find((line) => line.startsWith(id));
      if (nativeTitle && !cliLine?.includes(nativeTitle))
        evidence.failures.push({
          stage: label,
          source: "CLI",
          id,
          expectedTitle: nativeTitle,
          line: cliLine,
        });
    }
    assert.equal(
      await hash(liveDb(control.nativeId)),
      controlHash,
      label + " 对照数据库",
    );
    return sessions;
  };
  assert.equal((await nativeList("before", ids)).length, 2);
  const controlHash = await hash(liveDb(control.nativeId));
  const targetHash = await hash(liveDb(target.nativeId));

  const initialName = target.name || "新对话";
  const renamed = '发布记录「备忘」 "2026"';
  await rename(initialName, renamed);
  assert.equal(
    (await snapshot("renamed", ids)).find(
      ({ sessionId }) => sessionId === target.nativeId,
    ).title,
    renamed,
  );
  assert.equal(await hash(liveDb(target.nativeId)), targetHash);
  await captureStates("renamed", true);
  await page.reload();
  await hover(renamed);
  assert.equal(
    (await snapshot("reloaded", ids)).find(
      ({ sessionId }) => sessionId === target.nativeId,
    ).title,
    renamed,
  );

  const badTitle = "READBACK_FAULT_TITLE";
  const annotation = annotationFile(target.nativeId);
  const beforeAnnotation = await readFile(annotation);
  await recycleWorker({
    prepare: () => launchReadbackFault(annotation, badTitle),
  });
  await menu(renamed);
  await button("重命名").click();
  await page.getByLabel("对话名称").fill(badTitle);
  await button("保存").click();
  await captureError(/原生历史回读不一致/, "readback-rollback", false);
  await button("取消", page.getByRole("dialog")).click();
  if (await errorBanner.isVisible()) {
    await screenshot("readback-rollback-message");
    await button("关闭错误提示", errorBanner).click();
  }
  assert.deepEqual(await readFile(annotation), beforeAnnotation);
  assert.equal((await state()).sessions[target.id].name, renamed);
  assert.deepEqual(await readdir(transactions), []);
  await snapshot("rollback", ids);

  const locked = new DatabaseSync(liveDb(target.nativeId));
  try {
    locked.exec("BEGIN IMMEDIATE");
    const sqliteBusy = new DatabaseSync(liveDb(target.nativeId));
    try {
      assert.throws(
        () => sqliteBusy.exec("BEGIN IMMEDIATE"),
        (error) => {
          evidence.sqliteBusy = {
            errcode: error.errcode,
            message: error.message,
          };
          return error.errcode === 5;
        },
      );
    } finally {
      sqliteBusy.close();
    }
    await hover(renamed);
    await button("归档对话 " + renamed, sidebar).click();
    await captureError(/原生会话数据库仍在使用/, "sqlite-busy");
    assert.equal(Boolean((await state()).sessions[target.id].archived), false);
    await absent(parkedDb(target.nativeId));
  } finally {
    locked.close();
  }
  await snapshot("busy-released", ids);

  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE claudex_wal_probe (proof INTEGER); INSERT INTO claudex_wal_probe VALUES (42)");
    process.exit(0);
  `,
    liveDb(target.nativeId),
  ]);
  evidence.walBytesBeforeArchive = (
    await stat(liveDb(target.nativeId) + "-wal")
  ).size;
  assert(evidence.walBytesBeforeArchive > 0);
  await hover(renamed);
  await button("归档对话 " + renamed, sidebar).click();
  await Promise.race([
    title(renamed).waitFor({ state: "hidden" }),
    errorBanner.waitFor(),
  ]);
  if (await errorBanner.isVisible()) {
    const error = await errorBanner.innerText();
    assert.match(error, /原生会话数据库仍在使用|WAL 尚有未合并的数据/);
    assert.equal(Boolean((await state()).sessions[target.id].archived), false);
    await stat(liveDb(target.nativeId));
    await absent(parkedDb(target.nativeId));
    evidence.walRefusal = error;
    await captureError(
      /原生会话数据库仍在使用|WAL 尚有未合并的数据/,
      "wal-refused",
    );
    const db = new DatabaseSync(liveDb(target.nativeId));
    try {
      evidence.walRecovery = db
        .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
        .get();
      assert.equal(evidence.walRecovery.busy, 0);
    } finally {
      db.close();
    }
    console.log(
      "隔离数据库 WAL 手动合并后重试",
      JSON.stringify(evidence.walRecovery),
    );
    await hover(renamed);
    await button("归档对话 " + renamed, sidebar).click();
  }
  await title(renamed).waitFor({ state: "hidden" });
  assert.deepEqual(
    (await snapshot("archived", [control.nativeId])).map(
      ({ sessionId }) => sessionId,
    ),
    [control.nativeId],
  );
  await absent(liveDb(target.nativeId));
  await absent(liveDb(target.nativeId) + "-wal");
  await absent(parkedDb(target.nativeId) + "-wal");
  const checkpointed = new DatabaseSync(
    pathToFileURL(parkedDb(target.nativeId)).href + "?immutable=1",
    { readOnly: true },
  );
  try {
    evidence.walMergedValue = checkpointed
      .prepare("SELECT proof FROM claudex_wal_probe")
      .get().proof;
    assert.equal(evidence.walMergedValue, 42);
  } finally {
    checkpointed.close();
  }
  const archivedHash = await hash(parkedDb(target.nativeId));
  await workerRpc("thread/archive", { threadId: target.id });
  await snapshot("archive-idempotent", [control.nativeId]);
  assert.equal(await hash(parkedDb(target.nativeId)), archivedHash);
  console.log("网页改名、回滚、SQLITE_BUSY 保护、WAL 合并与重复归档通过");

  await recycleWorker();
  await button("查看归档对话", sidebar).click();
  await hover(renamed);
  assert.deepEqual(
    (await snapshot("bridgeAndWorkerRestarted", [control.nativeId])).map(
      ({ sessionId }) => sessionId,
    ),
    [control.nativeId],
  );
  await captureStates("archive", true);
  await hover(renamed);
  await button("恢复对话 " + renamed, sidebar).click();
  await page.getByText("目标记录已保存。", { exact: true }).waitFor();
  assert.equal(
    (await snapshot("restored", ids)).find(
      ({ sessionId }) => sessionId === target.nativeId,
    ).title,
    renamed,
  );
  await absent(parkedDb(target.nativeId));
  await workerRpc("thread/unarchive", { threadId: target.id });
  await snapshot("restore-idempotent", ids);
  assert.equal(await hash(liveDb(target.nativeId)), archivedHash);

  await recycleWorker({
    prepare: async () => {
      await interruptArchive(target.id);
      const [backup] = await readdir(transactions);
      const journal = JSON.parse(
        await readFile(join(transactions, backup, "journal.json"), "utf8"),
      );
      assert.equal(journal.nativeId, target.nativeId);
      assert.notEqual(
        (await state()).sessions[target.id].nativeHistoryOperation,
        journal.key,
      );
      await absent(liveDb(target.nativeId));
      assert.equal(await hash(parkedDb(target.nativeId)), archivedHash);
      evidence.interruptedJournal = {
        target: journal.nativeId,
        operation: journal.key,
        beforeWebSave: true,
      };
    },
  });
  assert.deepEqual(await readdir(transactions), []);
  await absent(parkedDb(target.nativeId));
  assert.equal(await hash(liveDb(target.nativeId)), archivedHash);
  await snapshot("journal-recovered", ids);
  await hover(renamed);
  await title(renamed).click();
  await page.getByText("目标记录已保存。", { exact: true }).waitFor();
  await captureStates("journal-recovered");

  rejectForkTitle = true;
  await page.locator(".assistant-message").hover();
  await button("从这里继续").click();
  const renameDialog = page.getByRole("dialog", { name: "重命名对话" });
  await renameDialog
    .getByText(/分支已创建，标题同步失败.*原生会话数据库仍在使用/)
    .waitFor();
  if (forkLockError) throw forkLockError;
  assert(forkLock);
  const branch = Object.values((await state()).sessions).find(
    (session) => session.source?.threadId === target.id,
  );
  assert(branch?.nativeId);
  await captureStates("fork-title-failed");
  forkLock.close();
  forkLock = undefined;
  const branchName = "隔离分支已改名";
  await page.getByLabel("对话名称").fill(branchName);
  await button("保存", renameDialog).click();
  await renameDialog.waitFor({ state: "hidden" });
  assert.equal((await state()).sessions[branch.id].name, branchName);
  await captureStates("fork-renamed");
  const branchList = await snapshot(
    "fork-renamed",
    [...ids, branch.nativeId],
    [branch.nativeId],
  );
  assert.equal(
    branchList.find(({ sessionId }) => sessionId === branch.nativeId)?.title,
    branchName,
  );
  assert.equal(
    Object.values((await state()).sessions).filter(
      (session) => session.source?.threadId === target.id,
    ).length,
    1,
  );

  await stat(liveDb(branch.nativeId));
  await rm(liveDb(branch.nativeId));
  await assert.rejects(
    workerRpc("thread/archive", { threadId: branch.id }),
    /找不到 agy 原生会话数据库，可使用删除清理网页记录/,
  );
  await workerRpc("thread/delete", { threadId: branch.id });
  assert.equal((await state()).sessions[branch.id].deleted, true);
  assert.equal(status(branch.nativeId), undefined);
  await absent(annotationFile(branch.nativeId));
  await title(branchName).waitFor({ state: "hidden" });
  await snapshot("ghost-deleted", ids, [branch.nativeId]);

  await hover(renamed);
  await title(renamed).click();
  await page.getByText("目标记录已保存。", { exact: true }).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await button("显示侧栏").click();
  await menu(renamed);
  await button("删除对话").click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByText("当前 Antigravity 原生会话也将永久删除。项目文件会保留。")
    .waitFor();
  await captureStates("delete-confirm");
  await button("取消", dialog).click();
  await title(renamed).waitFor();
  await menu(renamed);
  await button("删除对话").click();
  await button("删除对话", dialog).click();
  await dialog.waitFor({ state: "hidden" });
  await title(renamed).waitFor({ state: "hidden" });

  for (const file of [
    liveDb(target.nativeId),
    liveDb(target.nativeId) + "-wal",
    liveDb(target.nativeId) + "-shm",
    parkedDb(target.nativeId),
    join(profile, "annotations", target.nativeId + ".pbtxt"),
    join(
      profile,
      "brain",
      target.nativeId,
      ".system_generated/logs/transcript.jsonl",
    ),
  ])
    await absent(file);
  assert.equal(status(target.nativeId), undefined);
  for (const path of [
    "jetbox_summaries_proto.pb",
    "cache/conversation_metadata.json",
    "cache/last_conversations.json",
  ]) {
    const content = await readFile(join(profile, path)).catch((error) => {
      if (error.code === "ENOENT") return Buffer.alloc(0);
      throw error;
    });
    assert(!content.includes(target.nativeId), path);
  }
  assert.deepEqual(
    (await snapshot("deleted", [control.nativeId])).map(
      ({ sessionId }) => sessionId,
    ),
    [control.nativeId],
  );
  assert.equal(await hash(liveDb(control.nativeId)), controlHash);
  assert.equal((await state()).sessions[target.id].deleted, true);
  evidence.deletedIndex = true;
  evidence.controlHistoryUnchanged = controlHash;
  if (await button("显示侧栏").isVisible()) await button("显示侧栏").click();
  await hover(controlName);
  await page.emulateMedia({ colorScheme: "light" });
  await screenshot("deleted-mobile-light");
  await button("收起侧栏", sidebar).click();
  await page.waitForFunction(
    () =>
      !document
        .querySelector("#project-sidebar")
        .contains(document.activeElement),
  );

  await verifyToolAndCompaction();

  for (const width of [390, 1400]) {
    await page.setViewportSize({ width, height: 844 });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await appearance.locator("#zoomLevel").selectOption(String(scale));
        await page.waitForFunction(
          (scale) => Math.abs(devicePixelRatio - scale) < 0.02,
          scale,
        );
        const geometry = await page.evaluate(() => ({
          viewport: innerWidth,
          scroll: document.documentElement.scrollWidth,
          dpr: devicePixelRatio,
        }));
        assert(
          Math.abs(geometry.viewport - width / scale) <= 1 &&
            geometry.scroll <= geometry.viewport + 1,
        );
        evidence.layout.push({ width, colorScheme, scale, ...geometry });
      }
      await appearance.locator("#zoomLevel").selectOption("1");
    }
  }
  await appearance.close();
  assert(
    !JSON.stringify(evidence.operations).includes(
      "当前 agy 版本的原生历史写入尚未验证",
    ),
  );
  const cliMismatches = evidence.failures.filter(
    ({ source }) => source === "CLI",
  );
  const snapshots = Object.keys(evidence.native);
  for (const read of cliMismatches) {
    if (!read.expectedTitle) continue;
    const later = snapshots.slice(snapshots.indexOf(read.stage) + 1);
    read.refreshedAt = later.find((label) =>
      evidence.cliAfterAcp[label]
        .split("\n")
        .some(
          (line) =>
            line.startsWith(read.id) && line.includes(read.expectedTitle),
        ),
    );
  }
  const unresolvedCliMismatches = cliMismatches.filter(
    ({ refreshedAt }) => !refreshedAt,
  );
  console.log(
    JSON.stringify({
      version,
      operations: evidence.operations.length,
      nativeListChecks: Object.keys(evidence.native),
      workerRestarts: evidence.restarts,
      cliMismatches,
      controlHash,
      layout: evidence.layout.length,
    }),
  );
  assert.deepEqual(
    unresolvedCliMismatches,
    [],
    "CLI 列表与预期标题或可见性不一致",
  );
}

try {
  await run();
} catch (error) {
  await page?.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  const workerLog = await readFile(
    join(root, "backends/agy/worker.log"),
    "utf8",
  ).catch(() => "");
  if (workerLog) await writeFile(join(output, "worker.log"), workerLog);
  throw error;
} finally {
  forkLock?.close();
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  await context?.close();
  await app?.close();
  const remaining = await connectIpc(socket).catch(() => null);
  remaining?.close();
  if (remaining) await stopWorker();
  if (
    faultWorker &&
    faultWorker.exitCode === null &&
    faultWorker.signalCode === null
  ) {
    const exited = once(faultWorker, "exit");
    faultWorker.kill();
    await exited;
  }
  await new Promise((resolve) => model.close(resolve));
  await rm(root, { recursive: true, force: true });
  await absent(root);
  console.log("隔离目录已清理，Worker 已退出");
}
