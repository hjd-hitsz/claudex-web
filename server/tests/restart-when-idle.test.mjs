import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { authenticationFixture } from "../../tests/helpers/auth.mjs";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";

const execute = promisify(execFile);
const entry = new URL("../../scripts/restart-when-idle.mjs", import.meta.url);

async function waitFor(read) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(25);
  }
  assert.fail("等待重启检查结果超时");
}

async function watcher(t, state, fail = false) {
  const directory = await mkdtemp(join(tmpdir(), "claudex-web-idle-restart-"));
  const auth = await authenticationFixture(directory);
  const record = join(directory, "restart.json");
  await writeFile(
    join(directory, "systemctl"),
    `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2))); process.exit(${fail ? 1 : 0});\n`,
    { mode: 0o755 },
  );
  let healthChecks = 0;
  const server = https.createServer(auth.tls, (request, response) => {
    if (request.url === "/api/maintenance/prepare") {
      assert.equal(request.method, "POST");
      response.end(JSON.stringify({ protected: true }));
      return;
    }
    assert.equal(request.url, "/healthz");
    healthChecks++;
    response.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        ready: healthChecks > 1,
        version: { displayVersion: "fixture-updated" },
      }),
    );
  });
  const sockets = new WebSocketServer({ server });
  const requests = [];
  sockets.on("connection", (socket, request) => {
    assert.equal(request.url, "/maintenance");
    assert.equal(
      request.headers.authorization,
      "Bearer fixture-maintenance-token",
    );
    socket.on("message", (bytes) => requests.push(JSON.parse(bytes)));
    socket.send(JSON.stringify({ method: "lan/state", params: state }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { watchForIdle } from ${JSON.stringify(entry.href)}; await watchForIdle();`,
    ],
    {
      env: {
        ...process.env,
        PORT: String(server.address().port),
        CODEX_HOME: directory,
        CLAUDEX_WEB_CONFIG_DIR: directory,
        PATH: directory + ":" + process.env.PATH,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  child.stdout.on("data", (bytes) => (log += bytes));
  child.stderr.on("data", (bytes) => (log += bytes));
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    for (const socket of sockets.clients) socket.terminate();
    await new Promise((resolve) => sockets.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await waitFor(() => log.includes("直接更新"));
  return {
    requests,
    log: () => log,
    healthChecks: () => healthChecks,
    restarted: () =>
      readFile(record, "utf8")
        .then(JSON.parse)
        .catch(() => null),
    exited,
    emit(method, params) {
      for (const socket of sockets.clients)
        socket.send(JSON.stringify({ method, params }));
    },
  };
}

const idle = {
  ready: true,
  activeTurns: {},
  compactions: {},
  terminals: { "open-shell": { running: true } },
};

test("空闲重启入口提交独立用户单元后退出，执行终端无法进入等待模式", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "claudex-idle-submission-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const record = join(directory, "unit.json");
  await writeFile(
    join(directory, "systemctl"),
    "#!/bin/sh\nprintf '%s\\n' 'FragmentPath=' 'Transient=no'\n",
    { mode: 0o755 },
  );
  await writeFile(
    join(directory, "systemd-run"),
    `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: directory + ":" + process.env.PATH,
    PORT: "9999",
    CLAUDEX_WEB_CONFIG_DIR: directory,
  };
  const { stdout } = await execute(process.execPath, [fileURLToPath(entry)], {
    env,
    timeout: 5000,
  });
  assert.match(stdout, /已提交网页直接更新/);
  const args = JSON.parse(await readFile(record, "utf8"));
  assert(args.includes("--no-block"));
  assert(args.includes("--unit=claudex-web-restart-when-idle.service"));
  assert(args.includes("--setenv=PORT=9999"));
  assert(args.includes("--setenv=CLAUDEX_WEB_CONFIG_DIR=" + directory));
  assert.deepEqual(args.slice(-4), [
    "--",
    process.execPath,
    fileURLToPath(entry),
    "--watch",
  ]);
  await assert.rejects(
    execute(process.execPath, [fileURLToPath(entry), "--watch"], { env }),
    /更新进程由 systemd 用户单元启动/,
  );
});

test("空闲重启优先提交已安装的持久用户单元", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "claudex-idle-persistent-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const record = join(directory, "unit.json");
  await writeFile(
    join(directory, "systemctl"),
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[1] === "show") console.log("FragmentPath=/fixture/idle.service\\nTransient=no");
else writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));`,
    { mode: 0o755 },
  );
  const { stdout } = await execute(process.execPath, [fileURLToPath(entry)], {
    env: { ...process.env, PATH: directory + ":" + process.env.PATH },
    timeout: 5000,
  });
  assert.match(stdout, /已提交网页直接更新/);
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")), [
    "--user",
    "start",
    "--no-block",
    "claudex-web-restart-when-idle.service",
  ]);
});

test("网页终端保持打开时执行重启，健康检查就绪后报告实际版本", async (t) => {
  const app = await watcher(t, idle);
  const output = setInterval(() => {
    app.emit("lan/terminalStarted", { processId: "another-shell" });
    app.emit("command/exec/outputDelta", {
      processId: "open-shell",
      deltaBase64: "",
    });
  }, 50);
  t.after(() => clearInterval(output));
  assert.deepEqual(await waitFor(app.restarted), [
    "--user",
    "restart",
    "claudex-web.service",
  ]);
  assert.deepEqual(await app.exited, [0, null]);
  assert.equal(app.healthChecks(), 2, "健康接口未就绪时继续验证");
  assert.match(app.log(), /通过健康检查，运行版本：fixture-updated/);
  assert.deepEqual(app.requests, [], "等待程序不向终端或任务发送停止请求");
});

test("活动轮次、失联后台任务和未结束整理不作为重启门槛", async (t) => {
  const app = await watcher(t, {
    ...idle,
    activeTurns: { current: "still-running" },
    backgroundTasks: { dead: "unknown" },
    compactions: { current: { status: "starting" } },
  });
  await waitFor(app.restarted);
  assert.deepEqual(await app.exited, [0, null]);
  assert(!app.log().includes("等待空闲"));
  assert.deepEqual(app.requests, []);
});

test("重启失败时返回失败状态并保留错误日志", async (t) => {
  const app = await watcher(t, idle, true);
  assert.deepEqual(await app.exited, [1, null]);
  assert.match(app.log(), /Command failed/);
  assert.equal(app.healthChecks(), 0);
  assert(!app.log().includes("通过健康检查"));
});

test("直接交接按指定服务命名独立更新单元，拒绝无效单元名", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "claudex-isolated-update-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const record = join(directory, "args.json");
  await writeFile(
    join(directory, "systemctl"),
    `#!${process.execPath}\nimport{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(record)},JSON.stringify(process.argv.slice(2)));if(process.argv.includes('show'))console.log('FragmentPath=/fixture/unit\\nTransient=no');\n`,
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    PATH: directory + ":" + process.env.PATH,
    CLAUDEX_WEB_SERVICE_UNIT: "claudex-web-isolated.service",
  };
  await execute(process.execPath, [fileURLToPath(entry)], { env });
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")), [
    "--user",
    "start",
    "--no-block",
    "claudex-web-isolated-restart-when-idle.service",
  ]);
  await assert.rejects(
    execute(process.execPath, [fileURLToPath(entry)], {
      env: { ...env, CLAUDEX_WEB_SERVICE_UNIT: "../invalid" },
    }),
    /须为 systemd 服务单元名/,
  );
});
