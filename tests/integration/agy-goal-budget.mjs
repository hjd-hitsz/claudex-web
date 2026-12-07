import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { connectIpc } from "../../server/src/backends/agy/worker-ipc.mjs";
import { readConfig } from "../../server/src/config.mjs";

const output = resolve(
  process.env.AGY_GOAL_OUTPUT || ".cache/agy-w45/native-" + Date.now(),
);
const root = join(output, "isolated"),
  home = join(root, "home"),
  stateDir = join(root, "agy"),
  socket = join(root, "w.sock");
await mkdir(join(home, ".gemini/antigravity-cli"), {
  recursive: true,
  mode: 0o700,
});
await mkdir(stateDir, { recursive: true, mode: 0o700 });
await writeFile(
  join(home, ".gemini/antigravity-cli/settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
let calls = 0,
  titles = 0,
  scenario = "budget";
const scenarioSteps = new Map();
let daemonThreadId;
const modelRequests = [],
  events = [],
  hookCalls = [];
const model = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const gen = /generatecontent/i.test(req.url),
    title = JSON.stringify(body.systemInstruction).includes(
      "conversation title generator",
    );
  if (gen) {
    if (title) titles++;
    else {
      calls++;
      modelRequests.push({ scenario, body });
    }
  }
  const childModel = JSON.stringify(body.systemInstruction).includes(
    "subagent_reminder",
  );
  if (gen && !title && childModel) await delay(1200);
  const step = (scenarioSteps.get(scenario) ?? 0) + 1;
  if (gen && !title && !childModel) scenarioSteps.set(scenario, step);
  const text = title
    ? "Isolated goal fixture"
    : [
          "budget",
          "background",
          "daemon-mcp-complete",
          "daemon-mcp-blocked",
          "lost-PreInvocation",
          "lost-PostInvocation",
          "lost-PreToolUse",
        ].includes(scenario)
      ? "Pending audit"
      : "实际产物已核对\n<!-- GOAL_COMPLETE -->";
  let parts = [{ text: childModel ? "CHILD_DONE" : text }];
  if (gen && !title && !childModel && scenario === "subagent" && step === 1)
    parts = [
      {
        functionCall: {
          name: "invoke_subagent",
          args: {
            TypeName: "self",
            Role: "GOAL_CHILD",
            Prompt: "GOAL_CHILD return evidence",
            Workspace: "inherit",
          },
        },
      },
    ];
  if (
    gen &&
    !title &&
    (scenario === "background" ||
      scenario.startsWith("daemon-mcp-") ||
      scenario === "lost-PreToolUse") &&
    step === 1
  )
    parts = [
      {
        functionCall: {
          name: "run_command",
          args: {
            CommandLine: "printf GOAL_BEGIN; sleep 2; printf GOAL_DONE",
            WaitMsBeforeAsync: 500,
            IsDaemon: true,
            toolSummary: "isolated goal background",
          },
        },
      },
    ];
  if (gen && !title && scenario === "quota") {
    res.writeHead(429, { "content-type": "application/json" }).end(
      JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Quota exceeded for isolated fixture",
        },
      }),
    );
    return;
  }
  if (gen && !title && scenario.startsWith("daemon-mcp-") && step >= 3) {
    const { goal } = await rpc("thread/goal/get", { threadId: daemonThreadId });
    parts = [
      {
        functionCall: {
          name: "mcp_claudex_conversation_update_goal",
          args: {
            goalId: goal.id,
            revision: goal.revision,
            status: scenario.endsWith("complete") ? "complete" : "blocked",
            evidence: "native daemon callback evidence",
            toolSummary: "Daemon goal report",
          },
        },
      },
    ];
  }
  const result = {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 200,
      candidatesTokenCount: 10,
      cachedContentTokenCount: 30,
      thoughtsTokenCount: 5,
      totalTokenCount: 215,
    },
  };
  if (/streamGenerateContent/i.test(req.url))
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end("data: " + JSON.stringify(result) + "\n\n");
  else
    res.end(
      JSON.stringify(
        gen
          ? result
          : /countTokens/i.test(req.url)
            ? { totalTokens: 200 }
            : { models: [] },
      ),
    );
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
  GEMINI_API_KEY: "isolated-placeholder",
  GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + model.address().port,
  AGY_DISABLE_TELEMETRY: "1",
};
const executable = execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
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
let peer,
  child,
  log = "";
const rpc = (method, params) => peer.call("rpc", { method, params });
async function start() {
  await rm(socket, { force: true });
  child = spawn(
    process.execPath,
    [
      "--import",
      "./tests/helpers/test-console.mjs",
      "tests/helpers/agy-goal-worker.mjs",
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
  assert.ok(peer, log);
  const state = await peer.call("state");
  assert.equal(state.params.ready, true, state.params.error);
}
async function stop() {
  if (!peer) return;
  const exited = once(child, "exit");
  await peer.call("shutdown");
  peer.close();
  peer = undefined;
  await exited;
}
async function until(read, check, label) {
  const deadline = Date.now() + 30000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(
    label + ": " + JSON.stringify(value) + "\n" + log.slice(-2500),
  );
}
try {
  await start();
  const { thread } = await rpc("thread/start", { cwd: root });
  const threadId = thread.id;
  let result = await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: 0,
    objective: "核对隔离fixture",
    tokenBudget: 185,
  });
  result = await until(
    () => rpc("thread/goal/get", { threadId }),
    (r) => r.goal.status !== "active",
    "budget gate",
  );
  assert.equal(result.goal.status, "budgetLimited", JSON.stringify(result));
  assert.equal(result.goal.tokensUsed, 185);
  assert.equal(calls, 1, "next model invocation blocked; title excluded");
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "settle",
  );
  const limited = result.goal;
  await stop();
  await start();
  result = await rpc("thread/goal/get", { threadId });
  assert.equal(result.goal.status, "budgetLimited");
  assert.equal(result.goal.tokensUsed, 185);
  assert.equal(calls, 1);
  scenario = "complete";
  result = await rpc("thread/goal/set", {
    threadId,
    origin: "user",
    expectedRevision: result.revision,
    tokenBudget: 1000,
  });
  result = await until(
    () => rpc("thread/goal/get", { threadId }),
    (r) => r.goal.status === "complete" || r.goal.status === "blocked",
    "resume completion",
  );
  assert.equal(result.goal.status, "complete", JSON.stringify(result));
  assert.equal(result.goal.tokensUsed, 370);
  assert.equal(calls, 2);
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "complete settled",
  );
  const hooks = JSON.parse(
    await readFile(join(stateDir, "launch/.agents/hooks.json"), "utf8"),
  );
  assert.deepEqual(Object.keys(hooks["claudex-goal"]), [
    "PreInvocation",
    "PostInvocation",
    "PreToolUse",
    "Stop",
  ]);
  const completed = result.goal;
  await stop();
  await start();
  result = await rpc("thread/goal/get", { threadId });
  assert.equal(result.goal.status, "complete");
  assert.equal(result.goal.tokensUsed, 370);
  // Missing hook command: Worker must cancel rather than silently run forever.
  scenario = "subagent";
  const childStartCalls = calls;
  const parent = await rpc("thread/start", { cwd: root });
  await rpc("thread/goal/set", {
    threadId: parent.thread.id,
    origin: "user",
    expectedRevision: 0,
    objective: "核对子代理用量",
    tokenBudget: 2000,
  });
  const childResult = await until(
    () => rpc("thread/goal/get", { threadId: parent.thread.id }),
    (r) => ["complete", "blocked"].includes(r.goal.status),
    "subagent complete",
  );
  assert.equal(
    childResult.goal.status,
    "complete",
    JSON.stringify(childResult),
  );
  assert.equal(childResult.goal.tokensUsed, (calls - childStartCalls) * 185);
  assert.ok(
    calls - childStartCalls >= 3,
    "parent and child calls were executed",
  );
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "subagent settled",
  );
  scenario = "background";
  const backgroundStartCalls = calls;
  const backgroundThread = await rpc("thread/start", { cwd: root });
  await rpc("thread/goal/set", {
    threadId: backgroundThread.thread.id,
    origin: "user",
    expectedRevision: 0,
    objective: "预算停止后后台完成仅入账",
    tokenBudget: 370,
  });
  const backgroundResult = await until(
    () => rpc("thread/goal/get", { threadId: backgroundThread.thread.id }),
    (r) => r.goal.status !== "active",
    "background budget gate",
  );
  assert.equal(backgroundResult.goal.status, "budgetLimited");
  await until(
    () =>
      rpc("thread/backgroundTasks/list", {
        threadId: backgroundThread.thread.id,
      }),
    (r) => r.completed.some((t) => t.status === "completed"),
    "background terminal card",
  );
  await until(
    () => peer.call("state"),
    (s) => !Object.keys(s.params.activeTurns).length,
    "background native settled",
  );
  assert.equal(
    calls - backgroundStartCalls,
    2,
    "native completion cannot borrow exhausted budget",
  );
  assert.equal(
    (await rpc("thread/goal/get", { threadId: backgroundThread.thread.id }))
      .goal.tokensUsed,
    370,
  );
  const daemonReports = [];
  for (const status of ["complete", "blocked"]) {
    scenario = "daemon-mcp-" + status;
    const { thread: daemon } = await rpc("thread/start", { cwd: root });
    daemonThreadId = daemon.id;
    await rpc("thread/goal/set", {
      threadId: daemon.id,
      origin: "user",
      expectedRevision: 0,
      objective: "原生 daemon MCP " + status,
      tokenBudget: null,
    });
    const reported = await until(
      () => rpc("thread/goal/get", { threadId: daemon.id }),
      (r) => r.goal.status !== "active",
      "daemon MCP " + status,
    );
    assert.equal(reported.goal.status, status, JSON.stringify(reported));
    const { thread: saved } = await rpc("thread/read", {
      threadId: daemon.id,
      includeTurns: true,
    });
    assert.ok(
      saved.turns.some((t) => t.trigger === "native_background"),
      "MCP reported from a native automatic turn",
    );
    daemonReports.push(reported.goal);
    await until(
      () => peer.call("state"),
      (s) => !Object.keys(s.params.activeTurns).length,
      "daemon report settled",
    );
  }
  const currentHooks = JSON.parse(
    await readFile(join(stateDir, "launch/.agents/hooks.json"), "utf8"),
  );
  const missingHooks = [];
  for (const event of ["PreInvocation", "PostInvocation", "PreToolUse"]) {
    scenario = "lost-" + event;
    const broken = structuredClone(currentHooks);
    delete broken["claudex-goal"][event];
    await writeFile(
      join(stateDir, "launch/.agents/hooks.json"),
      JSON.stringify(broken),
    );
    const { thread: missing } = await rpc("thread/start", { cwd: root });
    const startedAt = Date.now();
    await rpc("thread/goal/set", {
      threadId: missing.id,
      origin: "user",
      expectedRevision: 0,
      objective: "丢失 " + event + " 必须停止",
      tokenBudget: null,
    });
    const stopped = await until(
      () => rpc("thread/goal/get", { threadId: missing.id }),
      (r) => r.goal.status === "blocked",
      "missing " + event,
    );
    assert.equal(
      stopped.goal.error.code,
      "hookUnavailable",
      JSON.stringify(stopped),
    );
    missingHooks.push({
      event,
      elapsedMs: Date.now() - startedAt,
      goal: stopped.goal,
    });
    await until(
      () => peer.call("state"),
      (s) => !Object.keys(s.params.activeTurns).length,
      "lost hook settled",
    );
  }
  await writeFile(
    join(stateDir, "launch/.agents/hooks.json"),
    JSON.stringify(currentHooks),
  );
  scenario = "quota";
  const { thread: quotaThread } = await rpc("thread/start", { cwd: root });
  await rpc("thread/goal/set", {
    threadId: quotaThread.id,
    origin: "user",
    expectedRevision: 0,
    objective: "真实 CLI 额度错误投影",
    tokenBudget: null,
  });
  const quotaResult = await until(
    () => rpc("thread/goal/get", { threadId: quotaThread.id }),
    (r) => r.goal.status !== "active",
    "quota status",
  );
  assert.equal(
    quotaResult.goal.status,
    "usageLimited",
    JSON.stringify(quotaResult),
  );
  await writeFile(join(stateDir, "launch/.agents/hooks.json"), "{}");
  scenario = "fault";
  const created = await rpc("thread/start", { cwd: root });
  result = await rpc("thread/goal/set", {
    threadId: created.thread.id,
    origin: "user",
    expectedRevision: 0,
    objective: "hook失联必须停止",
    tokenBudget: null,
  });
  result = await until(
    () => rpc("thread/goal/get", { threadId: created.thread.id }),
    (r) => r.goal.status === "blocked",
    "missing hook watchdog",
  );
  assert.equal(result.goal.error.code, "hookUnavailable");
  const proof = {
    passed: true,
    version: execFileSync(executable, ["--version"], {
      encoding: "utf8",
    }).trim(),
    scope:
      "real isolated Worker + Exchange + installed AGY; synthetic Gemini HTTP, provider unverified",
    calls,
    titles,
    limited,
    completed,
    subagent: childResult.goal,
    background: backgroundResult.goal,
    fault: result.goal,
    missingHooks,
    daemonReports,
    quota: quotaResult.goal,
    checks: [
      "185 per invocation",
      "next invocation gated",
      "Stop terminal guard",
      "restart budget preserved",
      "resume total budget",
      "completion evidence",
      "missing hook blocked/cancelled",
    ],
  };
  await writeFile(join(output, "results.json"), JSON.stringify(proof, null, 2));
  console.log(
    JSON.stringify({
      ...proof,
      limited: limited.status,
      completed: completed.status,
      fault: result.goal.error.code,
      output,
    }),
  );
} finally {
  await stop().catch(() => child?.kill());
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
  await writeFile(join(output, "worker.log"), log);
  await writeFile(join(output, "events.json"), JSON.stringify(events, null, 2));
  await writeFile(
    join(output, "model.json"),
    JSON.stringify(modelRequests, null, 2),
  );
}
