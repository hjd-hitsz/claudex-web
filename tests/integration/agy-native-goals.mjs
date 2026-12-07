import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { connectIpc } from "../../server/src/backends/agy/worker-ipc.mjs";
import { readConfig } from "../../server/src/config.mjs";

// Real Worker IPC, Exchange and installed ACP CLI; goal CRUD never submits a model prompt.
const root = await mkdtemp(join(tmpdir(), "agy-goals-live-"));
const output = resolve(
  process.env.AGY_GOAL_OUTPUT || ".cache/agy-w3/integration",
);
const executable = execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
const version = execFileSync(executable, ["--version"], {
  encoding: "utf8",
}).trim();
const home = join(root, "home"),
  stateDir = join(root, "agy"),
  socket = join(root, "worker.sock");
await Promise.all(
  [home, stateDir, output, join(home, ".gemini/antigravity-cli")].map((p) =>
    mkdir(p, { recursive: true }),
  ),
);
await writeFile(
  join(home, ".gemini/antigravity-cli/settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
let modelCalls = 0;
const model = createServer((_req, res) => {
  modelCalls++;
  res.writeHead(500).end("Goal CRUD must not invoke the model");
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const runtimeEnv = {
  HOME: home,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: root,
  GEMINI_API_KEY: "isolated-goals",
  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${model.address().port}`,
  AGY_DISABLE_TELEMETRY: "1",
};
const config = readConfig({
  ...process.env,
  ...runtimeEnv,
  CLAUDEX_WEB_CONFIG_DIR: root,
  DEFAULT_CWD: root,
});
const options = join(root, "options.json");
await writeFile(
  options,
  JSON.stringify({
    backend: {
      id: "agy",
      type: "agy",
      stateDir,
      executable,
      proxy: { mode: "off" },
    },
    config,
    version: { version: "test" },
    runtimeEnv,
  }),
);
let child,
  peer,
  log = "";
const events = [];
async function open() {
  child = spawn(
    process.execPath,
    [
      "--import",
      "./tests/helpers/test-console.mjs",
      "server/src/backends/agy/worker-server.mjs",
      socket,
      options,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.on("data", (b) => {
    log += b;
  });
  child.stderr.on("data", (b) => {
    log += b;
  });
  for (let i = 0; i < 300; i++) {
    try {
      peer = await connectIpc(socket, (e) => events.push(e));
      break;
    } catch (e) {
      if (!["ENOENT", "ECONNREFUSED"].includes(e.code)) throw e;
      await delay(30);
    }
  }
  assert.ok(peer, "Worker IPC started");
  const state = await peer.call("state");
  assert.equal(state.params.ready, true, state.params.error);
  assert.equal(state.params.capabilities.goal, true);
}
const rpc = (method, params) => peer.call("rpc", { method, params });
async function stop() {
  if (!peer) return;
  const exited = once(child, "exit");
  await peer.call("shutdown");
  peer.close();
  peer = null;
  await exited;
}
try {
  await open();
  const { thread } = await rpc("thread/start", { cwd: root });
  const threadId = thread.id;
  const initial = await rpc("thread/goal/get", { threadId });
  assert.equal(initial.goal, null);
  let result = await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: 0,
    objective: "验证目标对象与持久化",
    status: "paused",
    tokenBudget: 1000,
    mutationId: "create",
  });
  const id = result.goal.id;
  assert.equal(result.goal.execution.state, "idle");
  const conflict = await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: 0,
    objective: "旧页面",
  });
  assert.equal(conflict.conflict, true);
  await stop();
  await open();
  result = await rpc("thread/goal/get", { threadId });
  assert.equal(result.goal.id, id);
  assert.equal(result.goal.status, "paused");
  assert.equal(result.goal.tokenBudget, 1000);
  result = await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: result.goal.revision,
    status: "paused",
  });
  const paused = result.goal;
  await stop();
  await open();
  result = await rpc("thread/goal/get", { threadId });
  assert.deepEqual(result.goal, paused);
  result = await rpc("thread/goal/clear", {
    threadId,
    origin: "user",
    expectedRevision: result.goal.revision,
  });
  assert.equal(result.goal, null);
  assert.ok(events.some((e) => e.method === "thread/goal/updated"));
  assert.ok(events.some((e) => e.method === "thread/goal/cleared"));
  assert.equal(modelCalls, 0);
  const proof = {
    passed: true,
    version,
    transport: "real Worker IPC → Exchange SQLite; real agy ACP initialize",
    modelCalls,
    checks: [
      "CRUD",
      "capability",
      "CAS conflict",
      "paused finite budget survives restart without a model request",
      "paused restart unchanged",
      "notifications",
      "clear",
    ],
    events: events.filter((e) => e.method.startsWith("thread/goal/")),
  };
  await writeFile(join(output, "results.json"), JSON.stringify(proof, null, 2));
  console.log(
    JSON.stringify({ ...proof, events: proof.events.length, output }),
  );
} finally {
  await stop().catch(() => {
    child?.kill();
  });
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
  await writeFile(join(output, "worker.log"), log);
  await rm(root, { recursive: true, force: true });
}
