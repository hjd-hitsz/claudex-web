import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createConversationManager } from "../../server/src/conversation-manager/manager.mjs";
import { externalId } from "../../server/src/conversation-manager/address.mjs";
import { connectIpc } from "../../server/src/backends/agy/worker-ipc.mjs";
import { validateAgyBackend } from "../../server/src/backends/agy/configuration.mjs";
import { readConfig } from "../../server/src/config.mjs";

const root = await mkdtemp(join(tmpdir(), "agy-peer-"));
const workerSocket = join(root, "worker.sock");
const optionsPath = join(root, "options.json");
const fault = join(root, "fault.json");
const log = join(root, "operations.jsonl");
const fixturePath = join(root, "agy");
const fixtureScript = fileURLToPath(
  new URL("../helpers/agy-fixture-cli.mjs", import.meta.url),
);
await writeFile(
  fixturePath,
  `#!/bin/sh\nexec "${process.execPath}" "${fixtureScript}" "$@"\n`,
  { mode: 0o700 },
);
const home = join(root, "home");
const profile = join(home, ".gemini", "antigravity-cli");
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: root,
  CODEX_HOME: root,
  CLAUDE_CONFIG_DIR: root,
  DEFAULT_CWD: root,
});
const backend = {
  ...validateAgyBackend({ enabled: true }, config),
  executable: fixturePath,
};
await mkdir(profile, { recursive: true, mode: 0o700 });
await writeFile(
  optionsPath,
  JSON.stringify({ backend, config, version: { displayVersion: "fixture" } }),
);
const manager = createConversationManager({
  configDir: root,
  retryMs: 30,
  reportError: (error) => {
    throw error;
  },
});
await manager.start();
let peer, worker, exited;
const raw = (method, params) => peer.call(method, params);
const adapter = {
  readThread: (id) => raw("conversation/read", { threadId: id }),
  observeThreads: () => raw("conversation/list"),
  deliver: (envelope) => raw("conversation/deliver", envelope),
  reconcile: (envelope) => raw("conversation/reconcile", envelope),
};
const bound = manager.bindBackend(backend, () => peer && adapter);
const senderId = "isolated-codex";
const sender = manager.bindBackend(
  { id: "codex", type: "codex", dataDir: root },
  () => ({
    readThread: async () => ({
      threadId: senderId,
      cwd: root,
      title: "隔离来源",
    }),
    observeThreads: async () => ({ threads: [], complete: true }),
  }),
);
const chat = (args) =>
  sender.callConversationTool({ threadId: senderId }, "thread_chat", args);
const workerScript = fileURLToPath(
  new URL("../../server/src/backends/agy/worker-server.mjs", import.meta.url),
);
const faultScript = fileURLToPath(
  new URL("../helpers/agy-peer-worker-fault.mjs", import.meta.url),
);
async function start() {
  worker = spawn(
    process.execPath,
    ["--import", faultScript, workerScript, workerSocket, optionsPath],
    {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        AGY_FIXTURE_PROFILE: profile,
        AGY_PEER_OPERATIONS: log,
        AGY_PEER_FAULT: fault,
      },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  exited = once(worker, "exit");
  for (let i = 0; !peer && i < 250; i++) {
    peer = await connectIpc(workerSocket, () => manager.wake()).catch(
      () => undefined,
    );
    if (!peer) await delay(20);
  }
  assert(peer, "隔离 Worker 未就绪");
  assert.equal((await raw("state")).params.ready, true);
  await raw("conversation/connect", bound.conversationToolEndpoint);
  manager.wake();
}
async function stop(signal = "SIGTERM") {
  const previous = peer;
  peer = undefined;
  previous?.close();
  if (worker?.exitCode === null && worker.signalCode === null)
    worker.kill(signal);
  if (exited) await exited;
}
const rpc = (method, params) => raw("rpc", { method, params });
async function status(messageId) {
  for (let i = 0; i < 320; i++) {
    const record = await chat({ action: "status", messageId });
    if (record.status === "delivered") return record;
    assert.notEqual(record.status, "failed", JSON.stringify(record));
    await delay(35);
  }
  throw new Error(
    "投递核对超时 " +
      JSON.stringify(await chat({ action: "status", messageId })),
  );
}
const operations = async () =>
  (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
try {
  await start();
  const { thread } = await rpc("thread/start", { cwd: root });
  const threadId = externalId({
    runtimeId: bound.conversationToolEndpoint.runtimeId,
    threadId: thread.id,
  });
  const send = (name) =>
    chat({ action: "send", threadId, requestId: name, body: name });
  for (const point of ["before-submit", "lost-response", "before-receipt"]) {
    const workerPid = worker.pid;
    // Arm by the body marker before dispatch. The test hook resolves the UUID
    // from the persisted envelope because the manager allocates it on acceptance.
    if (point !== "lost-response")
      await writeFile(fault, JSON.stringify({ point, body: point }));
    const accepted = await send(point);
    if (point !== "lost-response") {
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      await stop();
      await start();
      assert.notEqual(worker.pid, workerPid);
    }
    const delivered = await status(accepted.messageId);
    const trace = await operations();
    const prompts = trace.filter(
      (entry) =>
        entry.method === "session/prompt" &&
        entry.content?.startsWith(
          "Claudex thread_chat message " + accepted.messageId,
        ),
    );
    assert.equal(prompts.length, 1, JSON.stringify(trace));
    const peers = prompts[0].tools.filter((name) =>
      ["list_active_threads", "thread_chat", "read_thread"].includes(name),
    );
    assert.equal(new Set(peers).size, 3);
    assert.equal(peers.length, 3);
    if (point !== "before-submit")
      assert.equal(delivered.receipt.evidence.source, "agy-session-load");
    const history = await rpc("thread/turns/list", {
      threadId: thread.id,
      limit: 20,
    });
    assert.equal(
      history.data
        .flatMap(({ items }) => items)
        .filter(({ messageId }) => messageId === accepted.messageId).length,
      1,
    );
    console.log(
      `PASS ${point}: session/prompt exactly once, ${delivered.receipt.evidence.source}, 3 unique tools`,
    );
  }
  assert(
    (await operations()).filter(({ method }) => method === "session/load")
      .length >= 3,
  );
} finally {
  await manager.close();
  await stop();
  await rm(root, { recursive: true, force: true });
}
