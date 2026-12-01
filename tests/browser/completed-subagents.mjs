import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { connectCodex } from "../../packages/background-terminal/codex.mjs";
import { createWebApplication } from "../../server/src/application.mjs";
import { createAuthentication } from "../../server/src/auth.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { authenticationFixture } from "../helpers/auth.mjs";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const output = resolve(
  process.env.COMPLETED_SUBAGENTS_OUTPUT ||
    ".cache/related-background/completed-subagents",
);
const root = await mkdtemp(join(tmpdir(), "claudex-completed-agents-"));
const cwd = join(root, "workspace");
const codexHome = join(root, "codex");
await Promise.all(
  [output, cwd, codexHome].map((path) => mkdir(path, { recursive: true })),
);
const names = ["finepdfs_audit", "production_handoff", "remaining_corpus"];
const releaseActive = Promise.withResolvers();
const evidence = { views: {}, calls: [], navigation: [], native: [] };
let sequence = 0;
const models = createServer(async (request, response) => {
  if (request.url !== "/v1/responses") return response.writeHead(404).end();
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  const history = JSON.stringify(body.input);
  const prompt = (body.input || [])
    .filter(({ role }) => role === "user")
    .flatMap(({ content }) => (content || []).map(({ text }) => text))
    .join("\n");
  const tools = (body.tools || []).flatMap(
    (item) =>
      item.tools?.map((tool) => ({ ...tool, namespace: item.name })) || [item],
  );
  const id = "fixture-" + ++sequence;
  function tool(name, call_id, input) {
    const spec = tools.find((tool) => tool.name === name);
    assert(spec, name + " missing from native model request");
    evidence.calls.push({ name, call_id, input });
    return {
      id: "fc_" + call_id,
      type: "function_call",
      name,
      namespace: spec.namespace,
      call_id,
      arguments: JSON.stringify(input),
    };
  }
  const parent = prompt.includes("AGENT_LIST_PROOF");
  const child =
    !parent && names.find((name) => history.includes("AGENT_CASE_" + name));
  const title = body.text?.format?.type === "json_schema";
  let item;
  if (!title && child === "remaining_corpus") {
    await releaseActive.promise;
  } else if (!title && child && !history.includes("shell-" + child)) {
    item = tool("exec_command", "shell-" + child, {
      cmd: `printf '%s\\n' '${child}'; exec sleep 90`,
      yield_time_ms: 1000,
      login: false,
    });
  } else if (
    !title &&
    parent &&
    tools.some(({ name }) => name === "spawn_agent")
  ) {
    const name = names.find((name) => !history.includes("spawn-" + name));
    if (name)
      item = tool("spawn_agent", "spawn-" + name, {
        ...(tools.find((tool) => tool.name === "spawn_agent").parameters
          ?.properties?.task_name
          ? { task_name: name }
          : { name }),
        fork_turns: "none",
        message: "AGENT_CASE_" + name,
      });
    else if (!history.includes("shell-parent"))
      item = tool("exec_command", "shell-parent", {
        cmd: "printf 'main-fixture\\n'; exec sleep 90",
        yield_time_ms: 1000,
        login: false,
      });
  }
  evidence.calls.push({
    model: body.model,
    available: tools.map(({ name }) => name),
    child,
    parent,
  });
  item ??= {
    id: "answer-" + id,
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: title ? '{"title":"子代理列表验收"}' : "隔离子代理验证完成",
      },
    ],
  };
  const result = {
    id,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item },
      { type: "response.completed", response: result },
    ]
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
  );
});
await new Promise((done) => models.listen(0, "127.0.0.1", done));
await writeFile(
  join(codexHome, "config.toml"),
  `
    model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${models.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
`,
);
const reserve = createServer();
await new Promise((done) => reserve.listen(0, "127.0.0.1", done));
const upstream = "ws://127.0.0.1:" + reserve.address().port;
await new Promise((done) => reserve.close(done));
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: root,
  CODEX_HOME: codexHome,
  CODEX_APP_SERVER_URL: upstream,
  DEFAULT_CWD: cwd,
  HOST: "127.0.0.1",
  PORT: "0",
});
const settings = createBackendConfiguration(config);
await settings.save({ id: "claude", type: "claude", enabled: false });
await settings.save({ id: "agy", type: "agy", enabled: false });
await settings.save({
  id: "codex",
  type: "codex",
  enabled: true,
  backgroundTerminalEnabled: false,
});
const executable = process.env.CODEX_EXECUTABLE || "codex";
evidence.version = execFileSync(executable, ["--version"], {
  encoding: "utf8",
}).trim();
const native = spawn(executable, ["app-server", "--listen", upstream], {
  cwd,
  env: { ...process.env, CODEX_HOME: codexHome },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
native.stderr.on("data", (chunk) => {
  stderr = (stderr + chunk).slice(-4000);
});
const auth = await authenticationFixture(root);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: { displayVersion: "fixture" },
});
let browser, nativeRpc, page;
try {
  for (let attempt = 0; ; attempt++) {
    const ready = await fetch(
      upstream.replace("ws:", "http:") + "/readyz",
    ).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) break;
    if (attempt === 100) assert.fail("Codex app-server 未就绪");
    await delay(50);
  }
  await app.start();
  nativeRpc = await connectCodex(upstream, {
    event({ method, params }) {
      if (
        ["turn/completed", "item/completed"].includes(method) &&
        (method !== "item/completed" ||
          params.item?.type === "subAgentActivity")
      )
        evidence.native.push({
          method,
          threadId: params.threadId,
          turn: params.turn?.status,
          item: params.item,
        });
    },
  });
  const { thread } = await nativeRpc.call("thread/start", {
    cwd,
    model: "gpt-5.4",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    config: { "features.multi_agent_v2": true },
  });
  await nativeRpc.call("turn/start", {
    threadId: thread.id,
    input: [{ type: "text", text: "AGENT_LIST_PROOF" }],
  });
  const url = "https://127.0.0.1:" + app.server.address().port;
  browser = await chromium.launchPersistentContext(join(root, "profile"), {
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
    ignoreHTTPSErrors: true,
    viewport: { width: 1400, height: 920 },
  });
  await browser.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
    },
  ]);
  page = await browser.newPage();
  page.addInitScript((id) => localStorage.setItem("cx-current", id), thread.id);
  await page.goto(url);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const open = () => button("展开对话详情").click();
  const rows = page.locator(".context-agent-row");
  const row = (name) =>
    rows.filter({ has: page.getByText(name, { exact: true }) });
  const terminal = page.getByRole("region", { name: "后台终端", exact: true });
  const group = (name) =>
    terminal.getByRole("group", { name: "子代理 " + name, exact: true });
  const agents = page.getByRole("region", { name: "子代理", exact: true });
  await page.locator(".context-tools").waitFor();
  if (await button("展开对话详情").isVisible()) await open();
  await group(names[0]).waitFor();
  await group(names[1]).waitFor();
  await terminal.getByRole("group", { name: "主会话", exact: true }).waitFor();
  await row(names[2]).getByText("运行中", { exact: true }).waitFor();
  for (const name of names.slice(0, 2))
    await row(name).getByText("已完成", { exact: true }).waitFor();
  assert.equal(await agents.locator(".background-task-row").count(), 0);
  assert.equal(
    await terminal.locator(".background-task-group-heading button").count(),
    0,
  );
  for (const width of [1400, 390]) {
    await page.setViewportSize({ width, height: 920 });
    if (width === 390) {
      await button("显示侧栏").click();
      await button("收起侧栏").click();
      await button("显示侧栏").waitFor();
      assert(
        await page.evaluate(() => !document.activeElement?.closest(".sidebar")),
      );
    }
    if (await button("展开对话详情").isVisible()) await open();
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForFunction((theme) => {
        const rows = [...document.querySelectorAll(".context-agent-title b")];
        return (
          rows.length === 3 &&
          rows.every((row) => {
            const { x, y, width, height } = row.getBoundingClientRect();
            const hit = document.elementFromPoint(
              x + width / 2,
              y + height / 2,
            );
            const red = Number(getComputedStyle(row).color.match(/\d+/)?.[0]);
            return hit === row && (theme === "dark" ? red > 180 : red < 100);
          })
        );
      }, theme);
      const view = await page.evaluate(() => ({
        viewport: innerWidth,
        count: Number(
          document.querySelector(
            ".context-agents .context-section-heading small",
          ).innerText,
        ),
        terminalCount: document.querySelector(
          ".context-background-tasks .context-section-heading small",
        ).innerText,
        groups: [
          ...document.querySelectorAll(
            ".background-task-groups .background-task-group",
          ),
        ]
          .filter((group) => group.querySelector(".background-task-group-name"))
          .map(
            (group) =>
              group.querySelector(".background-task-group-name").innerText,
          ),
        rows: [...document.querySelectorAll(".context-agent-row")].map(
          (row) => ({
            name: row.querySelector("b").innerText,
            status: row.querySelector("small[data-status]").innerText,
          }),
        ),
      }));
      assert.equal(view.viewport, width);
      assert.equal(view.count, 3);
      assert.equal(view.count, view.rows.length);
      assert.deepEqual(view.groups.toSorted(), names.slice(0, 2).toSorted());
      assert.deepEqual(
        view.rows.map(({ name }) => name),
        [names[2], ...names.slice(0, 2)],
      );
      assert.deepEqual(
        view.rows.map(({ status }) => status),
        ["运行中", "已完成", "已完成"],
      );
      evidence.views[width + "-" + theme] = view;
      await page.screenshot({
        path: join(output, width + "-" + theme + ".png"),
        animations: "disabled",
      });
    }
  }
  for (const [name, source, entry] of [
    [names[0], "子代理列表", row(names[0])],
    [names[1], "子代理列表", row(names[1])],
    [names[1], "子代理列表（键盘）", row(names[1])],
    [names[2], "子代理列表", row(names[2])],
  ]) {
    if (source === "子代理列表（键盘）") await entry.press("Enter");
    else await entry.click();
    await page
      .getByRole("region", { name: name + "的对话", exact: true })
      .waitFor();
    evidence.navigation.push({ name, source, opened: true });
    await button("返回概览").click();
  }
  evidence.passed = true;
  console.log(
    JSON.stringify({
      output,
      views: Object.keys(evidence.views),
      navigation: evidence.navigation,
    }),
  );
} catch (error) {
  evidence.error = error.message;
  console.error(stderr);
  await page?.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  releaseActive.resolve();
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await browser?.close();
  nativeRpc?.close();
  await app.close();
  if (native.exitCode === null && native.signalCode === null) {
    native.kill();
    await once(native, "exit");
  }
  models.closeAllConnections();
  await new Promise((done) => models.close(done));
  await rm(root, { recursive: true, force: true });
}
