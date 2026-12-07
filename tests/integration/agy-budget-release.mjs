import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { connectIpc } from "../../server/src/backends/agy/worker-ipc.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { writeNodeCli } from "../helpers/node-cli.mjs";

const output = resolve(
  process.env.AGY_BUDGET_OUTPUT || ".cache/agy-budget-release/integration",
);
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "agy-budget-release-"));
const home = join(root, "home"),
  stateDir = join(root, "agy"),
  socket = join(root, "worker.sock");
await Promise.all([home, stateDir].map((p) => mkdir(p, { recursive: true })));
let finish = false;
const calls = [],
  milestones = [],
  events = [];
const managed = process.env.AGY_BUDGET_MANAGED_TEST === "1";
const model = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, "Bearer synthetic-budget-token");
  const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  const call = {
    sequence: calls.length + 1,
    at: new Date().toISOString(),
    nativeId: body.nativeId,
    runId: body.runId,
    backgroundIncluded:
      body.prompt?.includes("BUDGET_BACKGROUND_RESULT") ?? false,
    input: 170,
    output: 15,
    cache: 30,
    thought: 5,
  };
  calls.push(call);
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      ...call,
      text: finish ? "产物已核对\n<!-- GOAL_COMPLETE -->" : "继续核对目标证据",
    }),
  );
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: root,
  GEMINI_BUDGET_FIXTURE_ROOT: root,
  GEMINI_BUDGET_FIXTURE_ENDPOINT: `http://127.0.0.1:${model.address().port}`,
};
for (const key of [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
])
  delete env[key];
const config = readConfig({
  ...env,
  CLAUDEX_WEB_CONFIG_DIR: root,
  DEFAULT_CWD: root,
});
const options = join(root, "options.json");
const executable = await writeNodeCli(
  join(root, "agy-cli"),
  "tests/helpers/agy-budget-cli.mjs",
);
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
    runtimeEnv: env,
  }),
);
let peer,
  worker,
  log = "";
const rpc = (method, params) => peer.call("rpc", { method, params });
async function until(read, check, label) {
  const deadline = Date.now() + 15000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error(
    label + ": " + JSON.stringify(value) + "\n" + log.slice(-3000),
  );
}
try {
  worker = spawn(
    process.execPath,
    [
      "--import",
      "./tests/helpers/test-console.mjs",
      managed
        ? "tests/helpers/agy-goal-worker.mjs"
        : "server/src/backends/agy/worker-server.mjs",
      socket,
      options,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  worker.stdout.on("data", (b) => {
    log += b;
  });
  worker.stderr.on("data", (b) => {
    log += b;
  });
  await until(
    async () => {
      try {
        peer = await connectIpc(socket, (e) => events.push(e));
        return true;
      } catch {
        return false;
      }
    },
    Boolean,
    "Worker IPC",
  );
  assert.equal((await peer.call("state")).params.ready, true);
  const { thread } = await rpc("thread/start", { cwd: root });
  const threadId = thread.id;
  const created = await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: 0,
    objective: "核对预算控制与恢复",
    tokenBudget: 370,
    ...(managed && { status: "paused" }),
  });
  if (managed) {
    await peer.call("fixture/background", {
      threadId,
      task: {
        id: "budget-background",
        goalId: created.goal.id,
        status: "completed",
        result: "BUDGET_BACKGROUND_RESULT",
        title: "Isolated completed work",
      },
    });
    await rpc("thread/goal/set", {
      threadId,
      origin: "user",
      expectedRevision: created.revision,
      status: "active",
    });
  }
  let result = await until(
    () => rpc("thread/goal/get", { threadId }),
    (r) => r.goal.status === "budgetLimited",
    "first limit",
  );
  assert.equal(result.goal.tokensUsed, 370);
  assert.equal(calls.length, 2);
  milestones.push({
    action: "limit",
    at: new Date().toISOString(),
    calls: calls.length,
    goal: result.goal,
  });
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "first settlement",
  );
  await delay(1100);
  assert.equal(
    calls.length,
    2,
    "no invocation after budget threshold across multiple production ticks",
  );
  await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: result.revision,
    tokenBudget: 555,
  });
  result = await until(
    () => rpc("thread/goal/get", { threadId }),
    (r) => r.goal.status === "budgetLimited" && r.goal.tokensUsed === 555,
    "raised budget",
  );
  assert.equal(calls.length, 3);
  milestones.push({
    action: "raise-and-limit",
    at: new Date().toISOString(),
    calls: calls.length,
    goal: result.goal,
  });
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "raised settlement",
  );
  finish = true;
  await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: result.revision,
    tokenBudget: null,
  });
  result = await until(
    () => rpc("thread/goal/get", { threadId }),
    (r) => r.goal.status === "complete",
    "unlimited resume",
  );
  assert.equal(result.goal.tokensUsed, 740);
  assert.equal(calls.length, 4);
  milestones.push({
    action: "unlimited-complete",
    at: new Date().toISOString(),
    calls: calls.length,
    goal: result.goal,
  });
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "final settlement",
  );
  const db = new DatabaseSync(
    join(root, "conversation-manager/exchange.sqlite"),
    { readOnly: true },
  );
  const data = db
    .prepare("SELECT record FROM runtime_documents WHERE key=?")
    .get(join(stateDir, "state.json"));
  const document = JSON.parse(data.record);
  db.close();
  const entries = Object.values(document.goalUsageEntries);
  assert.equal(entries.length, 4);
  assert.equal(
    entries.reduce((n, e) => n + e.tokens, 0),
    740,
  );
  assert.ok(
    entries.every(
      (e) =>
        e.tokens === e.raw.input + e.raw.output &&
        e.raw.cache === 30 &&
        e.raw.thought === 5,
    ),
  );
  if (managed) {
    assert.equal(
      new Set(calls.filter((c) => c.backgroundIncluded).map((c) => c.runId))
        .size,
      1,
    );
    const session = document.sessions[threadId];
    assert.equal(
      Object.values(session.goalRuns).filter((r) => r.results?.length).length,
      1,
    );
    assert.ok(
      Object.values(session.goalBackgroundResults).every((r) => r.consumedAt),
    );
  }
  const proof = {
    passed: true,
    syntheticCli: true,
    productionWorker: !managed,
    adapterPath: "production goal service without capability injection",
    backgroundConsumedOnce: managed || undefined,
    realAccountUsed: false,
    realQuotaConsumed: 0,
    network: "loopback HTTP only",
    counts: calls.map((c, i) => ({ ...c, cumulative: (i + 1) * 185 })),
    milestones,
    entries,
  };
  await writeFile(join(output, "results.json"), JSON.stringify(proof, null, 2));
  console.log(
    JSON.stringify({
      passed: true,
      calls: calls.length,
      tokens: 740,
      realQuotaConsumed: 0,
      output,
    }),
  );
} finally {
  if (peer) {
    await peer.call("shutdown").catch(() => {});
    peer.close();
  }
  worker?.kill();
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
  await writeFile(join(output, "worker.log"), log);
  await writeFile(join(output, "events.json"), JSON.stringify(events, null, 2));
  await rm(root, { recursive: true, force: true });
}
