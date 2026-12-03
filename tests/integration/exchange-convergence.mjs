import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  exchangeNativeFixture,
  until,
} from "../helpers/exchange-native-fixture.mjs";
import { createExchangeRuntimeStorage } from "../../server/src/exchange/runtime-storage.mjs";
import { createInteractionRelay } from "../../server/src/exchange/interaction-relay.mjs";
import { acceptDelegation } from "../../server/src/backends/delegation/delegation-store.mjs";
import { findCli } from "../../server/src/backends/cli-installation.mjs";
import {
  workerLocation,
  connectIpc,
} from "../../server/src/backends/agy/worker-ipc.mjs";

const output =
  process.env.EXCHANGE_PROOF_DIR || ".cache/exchange-stage3/convergence";
await mkdir(output, { recursive: true });
const f = await exchangeNativeFixture();
const results = [];
let proxy, relayStorage;
async function record(name, run) {
  const started = Date.now();
  try {
    const evidence = await run();
    results.push({
      name,
      status: "passed",
      durationMs: Date.now() - started,
      evidence,
    });
  } catch (error) {
    results.push({ name, status: "failed", error: error.stack });
    throw error;
  } finally {
    await writeFile(
      join(output, "results.json"),
      JSON.stringify({ root: f.root, results }, null, 2),
    );
    console.log(JSON.stringify(results.at(-1)));
  }
}
async function completed(threadId, turnId) {
  return until(
    () =>
      f.events.find(
        ({ method, params }) =>
          method === "turn/completed" &&
          params.threadId === threadId &&
          params.turn.id === turnId,
      ),
    "native completion",
    60000,
  );
}
async function start(backendId, extra = {}) {
  return (
    await f.rpc("thread/start", {
      backendId,
      cwd: f.cwd,
      ...(backendId === "claude"
        ? { model: "fixture-model", providerId: "fixture" }
        : { model: "gpt-5.4" }),
      ...extra,
    })
  ).thread.id;
}
async function input(threadId, text, extra = {}) {
  return (
    await f.rpc("turn/start", {
      threadId,
      input: [{ type: "text", text }],
      ...extra,
    })
  ).turn;
}
async function outbound(threadId) {
  return until(
    () =>
      f
        .facts("exchange")
        .find(
          (item) =>
            !item.executionWorkId &&
            item.envelope?.nativeTaskId &&
            f.facts("binding").find(({ id }) => id === item.to)?.threadId ===
              threadId.replace(/^backend:[^:]+:/, ""),
        ),
    "outbound result",
    60000,
  );
}
try {
  await record("claude_sdk_ask_codex_roundtrip", async () => {
    const threadId = await start("claude", { delegationMode: true });
    const turn = await input(threadId, "CASE_CLAUDE_SOURCE");
    await completed(threadId, turn.id);
    const result = await outbound(threadId);
    const delivery = await f.delivery(result.id, "delivered");
    return { threadId, exchangeId: result.id, taskId: result.taskId, delivery };
  });
  await record("codex_cli_ask_claude_roundtrip", async () => {
    const threadId = await start("codex", { delegationMode: true });
    const turn = await input(threadId, "CASE_CLAUDE_RESEARCH");
    await completed(threadId, turn.id);
    const result = await outbound(threadId);
    return {
      threadId,
      exchangeId: result.id,
      taskId: result.taskId,
      delivery: await f.delivery(result.id, "delivered"),
    };
  });
  for (const kind of ["question", "approval"])
    await record(
      `real_${kind}_decision_persisted_reconnect_and_late_receipt`,
      async () => {
        const threadId = await start(
          kind === "question" ? "claude" : "codex",
          kind === "approval"
            ? { sandbox: "workspace-write", approvalPolicy: "untrusted" }
            : {},
        );
        const turn = await input(
          threadId,
          kind === "question" ? "CASE_RELAY_INPUT" : "CASE_APPROVAL",
        );
        const native = await until(
          () =>
            f.events.find(
              ({ method, params }) =>
                (kind === "question"
                  ? method === "item/tool/requestUserInput"
                  : method?.endsWith("/requestApproval")) &&
                params.threadId === threadId,
            ),
          "SDK question",
        );
        const path = join(f.root, "relay-" + kind, "state.json");
        const ledgerPath = join(f.root, "relay-" + kind, "exchange.sqlite");
        relayStorage = createExchangeRuntimeStorage(
          path,
          { tasks: {}, receipts: {}, notices: {} },
          { ledgerPath, format: "native_json" },
        );
        const store = {
          ...relayStorage,
          async change(fn) {
            let result;
            await relayStorage.update(async (data) => {
              result = await fn(data);
              return data;
            });
            return result;
          },
        };
        const accepted = await store.change((data) =>
          acceptDelegation(data, {
            parent: {
              id: "relay-parent",
              cwd: f.cwd,
              sourceRuntime: "relay-source",
              sourceName: "fixture",
            },
            turn: { id: "parent-turn" },
            target: "claude",
            input: {
              request: "relay actual SDK question",
              request_id: "relay",
              scope: "implementation",
            },
            snapshot: { model: "fixture-model" },
          }),
        );
        await store.change((data) => {
          const task = data.tasks[accepted.task_id];
          task.executor = { runtimeId: "sdk-runtime", threadId };
          task.status = "waiting";
          Object.assign(task.steps[0], {
            turnId: turn.id,
            submittedAt: Date.now(),
          });
          task.request = {
            localId: "relay-input",
            native,
            runtimeId: "sdk-runtime",
            connectionKey: "before",
          };
        });
        const gate = Promise.withResolvers(),
          entered = Promise.withResolvers();
        const entry = {
          connectionKey: "after",
          adapter: { state: () => ({ params: { questions: [native] } }) },
        };
        const executor = {
          async resolve() {
            entered.resolve();
            await gate.promise;
            return entry;
          },
          respond: (_entry, request, result) => f.respond(request, result),
        };
        const relay = createInteractionRelay({
          store,
          executor,
          resolved() {},
          wake() {},
        });
        const response =
          kind === "approval"
            ? { decision: "decline" }
            : {
                answers: {
                  [native.params.questions[0].id]: { answers: ["Blue"] },
                },
              };
        const pending = relay.respond({ id: "relay-input", result: response });
        await entered.promise;
        const saved = (await store.read()).tasks[accepted.task_id].decisions[
          "relay-input"
        ];
        assert.equal(saved.phase, "decision_persisted");
        assert.equal(saved.attempts, undefined);
        await f.closeClient();
        await f.connect();
        gate.resolve();
        await pending;
        const nativeCompletion = await completed(threadId, turn.id);
        const current = (await store.read()).tasks[accepted.task_id];
        await relay.onCompletion(current, { id: turn.id, status: "completed" });
        const closed = (await store.read()).tasks[accepted.task_id].decisions[
          "relay-input"
        ];
        await relay.onCompletion((await store.read()).tasks[accepted.task_id], {
          id: turn.id,
          status: "interrupted",
        });
        const late = (await store.read()).tasks[accepted.task_id].decisions[
          "relay-input"
        ];
        assert.equal(late.phase, "resolved");
        assert.deepEqual(late.closed, closed.closed);
        assert.equal(late.observations.length, 1);
        await relayStorage.close();
        relayStorage = undefined;
        return {
          threadId,
          turnId: turn.id,
          requestId: native.id,
          persistedPhase: saved.phase,
          finalPhase: late.phase,
          attempts: late.attempts.length,
          lateObservations: late.observations.length,
          ledgerPath,
        };
      },
    );
  await record("agy_real_cli_ask_codex_roundtrip", async () => {
    const binary = await findCli("agy"),
      profile = join(f.root, "agy-profile");
    await mkdir(join(profile, "antigravity-cli"), { recursive: true });
    await writeFile(
      join(profile, "antigravity-cli", "settings.json"),
      JSON.stringify({
        auth: { type: "gemini-api-key" },
        modelProvider: "gemini",
        permissions: { allow: ["mcp(claudex_conversation)"] },
      }),
    );
    const quote = (s) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
    await writeFile(
      join(f.bin, "agy"),
      `#!/bin/sh\nexport GEMINI_API_KEY=isolated-fixture\nexport GOOGLE_GEMINI_BASE_URL=http://agy-fixture.invalid\nexec bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /run/user --bind ${quote(f.root)} ${quote(f.root)} --bind ${quote(profile)} ${quote(join(homedir(), ".gemini"))} --tmpfs ${quote(join(homedir(), ".config"))} --tmpfs ${quote(join(homedir(), ".local/share"))} --unsetenv DBUS_SESSION_BUS_ADDRESS --unsetenv XDG_RUNTIME_DIR --unsetenv GOOGLE_APPLICATION_CREDENTIALS ${quote(binary)} "$@" --disable-telemetry\n`,
      { mode: 0o700 },
    );
    let sequence = 0,
      returned = false;
    proxy = createServer(async (request, response) => {
      if (request.method === "GET")
        return response
          .writeHead(200, { "content-type": "application/json" })
          .end('{"models":[]}');
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw),
        text = JSON.stringify(body.contents ?? []);
      const tools = (body.tools ?? []).flatMap(
          (x) => x.functionDeclarations ?? [],
        ),
        tool = tools.find((x) => x.name.endsWith("_ask_codex"));
      const called =
        text.includes("functionResponse") && text.includes("ask_codex");
      returned ||= text.includes("委派执行结果");
      const part =
        !called && tool && !returned
          ? {
              functionCall: {
                name: tool.name,
                args: {
                  toolSummary: "Isolated Exchange roundtrip",
                  request: "CASE_AGY_CODEX_EXEC inspect isolated fixture",
                  request_id: "agy-roundtrip",
                  scope: "research",
                },
              },
            }
          : { text: "AGY_EXCHANGE_ROUNDTRIP" };
      const answer = {
        responseId: "exchange-" + ++sequence,
        candidates: [
          {
            index: 0,
            content: { role: "model", parts: [part] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 12,
          candidatesTokenCount: 5,
          totalTokenCount: 17,
        },
      };
      const stream = request.url.includes("streamGenerateContent");
      response
        .writeHead(200, {
          "content-type": stream ? "text/event-stream" : "application/json",
        })
        .end(
          stream
            ? "data: " + JSON.stringify(answer) + "\n\n"
            : JSON.stringify(answer),
        );
    });
    proxy.on("connect", (_req, socket) =>
      socket.end("HTTP/1.1 502 Isolated test\r\n\r\n"),
    );
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    await f.rpc("lan/backends/save", {
      id: "agy",
      type: "agy",
      enabled: true,
      proxy: { mode: "http", host: "127.0.0.1", port: proxy.address().port },
      delegates: {
        codex: { enabled: true, model: "gpt-5.4", effort: "low" },
        claude: {
          enabled: true,
          model: "fixture-model",
          providerId: "fixture",
        },
      },
    });
    const threadId = await start("agy", { model: "gemini-3.8-flash" });
    const turn = await input(threadId, "CASE_AGY_SOURCE", {
      delegateTo: "codex",
      model: "gemini-3.8-flash",
    });
    await completed(threadId, turn.id);
    const result = await outbound(threadId);
    const delivery = await f.delivery(result.id, "delivered");
    await until(() => returned, "agy result consumed", 60000);
    return {
      threadId,
      exchangeId: result.id,
      taskId: result.taskId,
      delivery,
      modelRequests: sequence,
      binary,
    };
  });
} finally {
  await relayStorage?.close();
  const location = workerLocation(join(f.root, "backends", "agy"));
  try {
    const peer = await connectIpc(location.socket);
    await peer.call("shutdown");
    peer.close();
  } catch {}
  await f.close();
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise((r) => proxy.close(r));
  }
  await writeFile(
    join(output, "native-requests.json"),
    JSON.stringify(f.nativeRequests, null, 2),
  );
}
