import assert from "node:assert/strict";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpSessions } from "../../server/src/backends/agy/acp-session.mjs";
import { createAgyExecutionBridge } from "../../server/src/backends/agy/execution-bridge.mjs";
import { createAgyStore } from "../../server/src/backends/agy/session-store.mjs";
import {
  receiveIpc,
  sendIpc,
} from "../../server/src/backends/agy/worker-ipc.mjs";
import { createAcpClient } from "../../server/src/backends/agy/acp-client.mjs";

const root = resolve(
  process.env.AGY_W1_OUTPUT || ".cache/agy-w1/native-" + Date.now(),
);
const home = join(root, "home"),
  cwd = join(root, "workspace"),
  stateDir = join(root, "state");
await Promise.all(
  [join(home, ".gemini/antigravity-cli"), cwd, stateDir].map((p) =>
    mkdir(p, { recursive: true }),
  ),
);
await writeFile(
  join(cwd, "GEMINI.md"),
  "W1_NATIVE_PROJECT_RULE: keep native project rules.\n",
);
await writeFile(
  join(home, ".gemini/antigravity-cli/settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "xdg-state"),
  XDG_CACHE_HOME: join(root, "cache"),
  GEMINI_API_KEY: "isolated-placeholder",
});
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
const wire = [],
  models = [],
  events = [],
  observations = [];
const steps = new Map();
let scenario;
const model = createServer(async (req, res) => {
  try {
    const raw = Buffer.concat(await Array.fromAsync(req)).toString(),
      body = raw ? JSON.parse(raw) : {};
    const scenario =
      /<USER_REQUEST>\s*(regular|daemon|subagent|\/plan)/
        .exec(JSON.stringify(body).replaceAll("\\n", "\n"))?.[1]
        ?.replace("/plan", "plan") || "plan";
    const title = JSON.stringify(body.systemInstruction).includes(
      "conversation title generator",
    );
    const child = JSON.stringify(body.systemInstruction).includes(
      "subagent_reminder",
    );
    let parts = [{ text: title ? "W1 native test" : "RESUMED_" + scenario }];
    if (/generatecontent/i.test(req.url) && !title) {
      models.push({ scenario, body, child });
      if (child) {
        await delay(1600);
        parts = [{ text: "CHILD_DONE" }];
      } else {
        const step = (steps.get(scenario) || 0) + 1;
        steps.set(scenario, step);
        if (step === 1 && scenario !== "plan")
          parts = [
            {
              functionCall: {
                name:
                  scenario === "subagent" ? "invoke_subagent" : "run_command",
                args:
                  scenario === "subagent"
                    ? {
                        TypeName: "self",
                        Role: "W1_CHILD",
                        Prompt: "W1_CHILD output marker",
                        Workspace: "inherit",
                      }
                    : {
                        CommandLine: "printf W1_BEGIN; sleep 2; printf W1_DONE",
                        WaitMsBeforeAsync: 500,
                        ...(scenario === "daemon" ? { IsDaemon: true } : {}),
                        toolSummary: "W1 native command",
                      },
              },
            },
          ];
        else if (step === 2) parts = [{ text: "PAUSED_" + scenario }];
      }
    }
    const result = {
      candidates: [
        { index: 0, content: { role: "model", parts }, finishReason: "STOP" },
      ],
      usageMetadata: {
        promptTokenCount: 200,
        candidatesTokenCount: 10,
        totalTokenCount: 210,
      },
    };
    if (/streamGenerateContent/i.test(req.url))
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end("data: " + JSON.stringify(result) + "\n\n");
    else
      res.end(
        JSON.stringify(
          /generateContent/i.test(req.url)
            ? result
            : /countTokens/i.test(req.url)
              ? { totalTokens: 200 }
              : { models: [] },
        ),
      );
  } catch (error) {
    res.writeHead(500).end(JSON.stringify({ error: error.message }));
  }
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:" + model.address().port;
const socket = join(root, "mcp.sock"),
  backend = { stateDir, proxy: { mode: "off" } };
const store = createAgyStore(stateDir);
let sessions;
const execution = createAgyExecutionBridge({ store, sessions: () => sessions });
const peers = new Set();
const mcp = createNetServer((peer) => {
  peers.add(peer);
  peer.on("error", () => {});
  peer.on("close", () => peers.delete(peer));
  receiveIpc(peer, (request) =>
    Promise.resolve()
      .then(() =>
        ({
          "mcp/list": execution.list,
          "mcp/ready": execution.mcpReady,
          "mcp/call": execution.invoke,
        })[request.method](request.params),
      )
      .then(
        (result) => sendIpc(peer, { id: request.id, result }),
        (error) => sendIpc(peer, { id: request.id, error: error.message }),
      ),
  );
});
mcp.listen(socket);
await once(mcp, "listening");
sessions = createAcpSessions({
  store,
  getBackend: () => backend,
  socket,
  execution,
  emit: (event) => events.push(structuredClone(event)),
  createClient: (options) => {
    const client = createAcpClient({
      ...options,
      onUpdate: (method, params) => {
        wire.push({ direction: "receive", method, params });
        options.onUpdate?.(method, params);
      },
    });
    const call = client.call;
    client.call = (method, params, ...rest) => {
      wire.push({ direction: "send", method, params });
      return call(method, params, ...rest);
    };
    return client;
  },
});
try {
  await sessions.connect(process.env.AGY_EXECUTABLE || "agy");
  for (scenario of ["regular", "daemon", "subagent", "plan"]) {
    const s = {
      id: "w1-" + scenario,
      cwd,
      turns: [],
      createdAt: Date.now() / 1000,
    };
    await store.change((data) => {
      data.sessions[s.id] = s;
    });
    const start = Date.now();
    const { turn } = await sessions.prompt(
      s,
      {
        id: "turn-" + scenario,
        items: [
          {
            id: "input-" + scenario,
            type: "userMessage",
            content: [{ type: "text", text: scenario }],
          },
        ],
      },
      {
        userInput: true,
        mode: scenario === "plan" ? "plan" : "default",
        ...(scenario === "plan" ? { nativeCommand: "plan" } : {}),
      },
      [
        {
          type: "text",
          text: scenario === "plan" ? "/plan W1_NATIVE_PLAN" : scenario,
        },
      ],
    );
    assert.equal(turn.status, "completed", JSON.stringify(turn.error));
    const elapsed = Date.now() - start;
    if (scenario === "daemon")
      assert.ok(
        elapsed < 1900,
        "daemon original RPC returns before command exit",
      );
    if (scenario === "regular")
      assert.ok(elapsed >= 1900, "regular keeps original request open");
    const deadline = Date.now() + 12000;
    let saved;
    do {
      await delay(150);
      saved = (await store.read()).sessions[s.id];
      if (
        scenario !== "daemon" ||
        saved.turns.some((t) => t.automatic && t.status === "completed")
      )
        break;
    } while (Date.now() < deadline);
    if (scenario === "daemon") {
      const automatic = saved.turns.filter((t) => t.automatic);
      assert.equal(automatic.length, 1);
      assert.equal(automatic[0].trigger, "native_background");
      assert.equal(automatic[0].status, "completed");
      assert.ok(automatic[0].items.some((i) => i.text === "RESUMED_daemon"));
      assert.equal(
        saved.turns[0].items.find((i) => i.arguments?.CommandLine)?.status,
        "completed",
      );
    }
    if (scenario !== "plan")
      assert.ok(
        Object.values(saved.nativeTasks || {}).some(
          (t) => t.kind === (scenario === "regular" ? "command" : scenario),
        ),
      );
    const entry = sessions.entries.get(s.id);
    assert.equal(
      entry.config.mode.currentValue,
      scenario === "plan" ? "plan" : "default",
    );
    assert.ok(!entry.mcpTools.some((n) => /^ask_/.test(n)));
    assert.ok(
      !wire.some(
        (x) =>
          x.method === "session/new" &&
          x.params?._meta?.antigravity?.systemPrompt?.append,
      ),
    );
    observations.push({ scenario, elapsed, session: saved });
  }
  assert.ok(
    models.some((x) =>
      JSON.stringify(x.body).includes("W1_NATIVE_PROJECT_RULE"),
    ),
    "native project rules reach the model",
  );
  assert.ok(
    models.some(
      (x) =>
        x.scenario === "plan" &&
        !x.child &&
        JSON.stringify(x.body.contents).includes("<PLAN>"),
    ),
    "native /plan context is expanded",
  );
  const tools = models.find((x) => x.scenario === "regular" && !x.child).body
    .tools;
  assert.ok(JSON.stringify(tools).includes("run_command"));
  assert.ok(JSON.stringify(tools).includes("invoke_subagent"));
  assert.ok(!JSON.stringify(tools).includes("ask_codex"));
  assert.equal(
    wire.filter((x) => x.direction === "send" && x.method === "session/prompt")
      .length,
    4,
    "automatic continuation sends no extra prompt",
  );
  console.log(
    JSON.stringify(
      {
        status: "passed",
        root,
        scenarios: observations.map(({ scenario, elapsed, session }) => ({
          scenario,
          elapsed,
          turns: session.turns.length,
          tasks: Object.values(session.nativeTasks || {}).map((t) => ({
            kind: t.kind,
            status: t.status,
          })),
        })),
        realCli: true,
        realModel: false,
      },
      null,
      2,
    ),
  );
} finally {
  await writeFile(
    join(root, "evidence.json"),
    JSON.stringify({ wire, models, events, observations }, null, 2),
  );
  sessions.close();
  for (const peer of peers) peer.destroy();
  await new Promise((r) => mcp.close(r));
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
}
