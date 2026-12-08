import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { documentOperations } from "../src/exchange/documents.mjs";
import { createExchangeRuntimeStorage } from "../src/exchange/runtime-storage.mjs";
import { openExchangeLedger } from "../src/exchange/ledger.mjs";
import { createDeliveryEngine } from "../src/exchange/delivery.mjs";
import { createWorkActivityReader } from "../src/exchange/work-views.mjs";
import { bindingId } from "../src/exchange/identity.mjs";
import { createDelegationRuntime } from "../src/backends/delegation/runtime.mjs";
import { cliIdentity } from "../src/updates/identity.mjs";
import { nativeBinaryIdentity } from "../src/backends/agy/native-metadata.mjs";
import { createServer } from "node:net";
import { readConfig } from "../src/config.mjs";
import { publishTarget } from "../src/updates/target.mjs";
import { createBackendConfiguration } from "../src/backends/configuration.mjs";
import { createExchangeServiceClient } from "../src/exchange/service-client.mjs";
import { exchangeServiceLocation } from "../src/exchange/service-location.mjs";
import { privateDirectory, receiveIpc, sendIpc } from "../src/ipc.mjs";

const layers = Object.fromEntries(
  ["target", "session", "task", "entry"].map((key) => [
    key,
    { source: key, version: 1, allow: ["message.accept"] },
  ]),
);

test("runtime storage readSnapshot reuses nested containers while read and update isolate mutations and evict idle snapshots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memory-bounds-doc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "exchange.sqlite");
  const docPath = join(root, "state.json");
  const storage = createExchangeRuntimeStorage(
    docPath,
    {
      tasks: {
        done: {
          id: "done",
          parentId: "parent",
          sourceRuntime: "fixture",
          status: "completed",
          steps: [
            { id: "step-1", request: "inspect", result: { answer: "ok" } },
          ],
        },
      },
      notices: {},
      receipts: {},
    },
    {
      ledgerPath,
      format: "native_json",
      runtimeId: "fixture",
      skipUnchanged: true,
    },
  );
  t.after(() => storage.close());
  const first = await storage.readSnapshot();
  const second = await storage.readSnapshot();
  assert.equal(first.tasks.done.steps, second.tasks.done.steps);
  const mutable = await storage.read();
  mutable.tasks.done.steps[0].result.answer = "local-only";
  assert.equal(
    (await storage.readSnapshot()).tasks.done.steps[0].result.answer,
    "ok",
  );
  await storage.update((data) => {
    data.tasks.done.steps[0].result.answer = "updated";
    return data;
  });
  const afterUpdate = await storage.readSnapshot();
  assert.equal(afterUpdate.tasks.done.steps[0].result.answer, "updated");
  assert.equal(first.tasks.done.steps[0].result.answer, "ok");

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE runtime_documents (key TEXT PRIMARY KEY, revision INTEGER, record TEXT)",
  );
  db.prepare("INSERT INTO runtime_documents VALUES (?,1,?)").run(
    "/ttl",
    JSON.stringify({ payload: { nested: "value" } }),
  );
  const docs = documentOperations(db, (fn) => fn(), { snapshotTtlMs: 30 });
  const a = docs.readDocument("/ttl", { copy: false });
  const b = docs.readDocument("/ttl", { copy: false });
  assert.equal(a.value, b.value);
  await delay(60);
  const c = docs.readDocument("/ttl", { copy: false });
  assert.notEqual(c.value, a.value);
  assert.deepEqual(c.value, a.value);
  docs.clearDocumentSnapshots();
});

test("idle delegation runtime stops rescheduling periodic scans until woken", async (t) => {
  let reads = 0;
  const tasks = {
    completed: {
      id: "completed",
      parentId: "parent",
      status: "completed",
      steps: [{ id: "s1", request: "done" }],
    },
  };
  const runtime = createDelegationRuntime({
    store: {
      read: async () => {
        reads++;
        return { tasks, notices: {}, receipts: {} };
      },
      change: async (fn) => fn({ tasks, notices: {}, receipts: {} }),
    },
    config: { configDir: tmpdir(), upstreamUrl: "ws://127.0.0.1:8765" },
    version: { displayVersion: "test" },
    emit: () => {},
    changed: () => {},
  });
  t.after(() => runtime.close());
  runtime.wake();
  await delay(50);
  assert.equal(reads, 1);
  await delay(2700);
  assert.equal(reads, 1, "idle runtime must not poll every 2.5s");
});

test("exchange ledger deduplicates unchanged waiting and reconcile_pending observations and avoids busy claim storms", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memory-bounds-ledger-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "exchange.sqlite");
  const ledger = await openExchangeLedger(ledgerPath);
  t.after(() => ledger.close());
  const generation = ledger.generation("target", "conn-1");

  const archivedExchange = ledger.admit({
    from: { runtimeId: "source", threadId: "sender" },
    to: { runtimeId: "target", threadId: "archived-thread" },
    namespace: "fixture",
    key: "archived-1",
    body: "archived wait",
    required: ["message.accept"],
    layers,
  });
  const busyExchange = ledger.admit({
    from: { runtimeId: "source", threadId: "sender" },
    to: { runtimeId: "target", threadId: "busy-thread" },
    namespace: "fixture",
    key: "busy-1",
    body: "busy wait",
    required: ["message.accept"],
    layers,
  });
  const replyExchange = ledger.admit({
    from: { runtimeId: "source", threadId: "sender" },
    to: { runtimeId: "target", threadId: "busy-thread" },
    replyTo: busyExchange.id,
    namespace: "fixture",
    key: "reply-1",
    body: "steer reply",
    required: ["message.accept"],
    layers,
  });
  const reconcileExchange = ledger.admit({
    from: { runtimeId: "source", threadId: "sender" },
    to: { runtimeId: "target", threadId: "reconcile-thread" },
    namespace: "fixture",
    key: "reconcile-1",
    body: "reconcile wait",
    required: ["message.accept"],
    layers,
  });
  const initialAttempt = ledger.claim(reconcileExchange.deliveryId, generation);
  ledger.observe(
    reconcileExchange.deliveryId,
    initialAttempt,
    "reconcile_pending",
    {
      status: "unknown",
      reason: "尚无可核对的原生输入回执。",
    },
  );

  let reconcileOutcome = {
    status: "unknown",
    evidence: undefined,
    reason: "尚无可核对的原生输入回执。",
  };
  let busyDelivered = [];
  const adapter = {
    async readThread(threadId) {
      if (threadId === "archived-thread") return { archived: true };
      if (threadId === "busy-thread")
        return { busy: true, busyReason: "会话正在执行" };
      return {};
    },
    async deliver(envelope) {
      busyDelivered.push(envelope.id);
      return { status: "delivered", evidence: { itemId: "steered" } };
    },
    async reconcile() {
      return reconcileOutcome;
    },
  };
  const engine = createDeliveryEngine({
    ledger,
    adapterFor: () => adapter,
    generationFor: () => generation,
    retryMs: 60000,
  });
  t.after(() => engine.close());

  await engine.pump();
  const archivedRev1 = ledger.get(
    "delivery",
    archivedExchange.deliveryId,
  ).revision;
  const reconcileRev1 = ledger.get(
    "delivery",
    reconcileExchange.deliveryId,
  ).revision;
  const evidenceCount1 = ledger.evidence(reconcileExchange.deliveryId).length;
  const caseVer1 = ledger.get(
    "evidence_case",
    ledger.get("exchange", reconcileExchange.id).evidenceId,
  ).evidenceVersion;

  assert.deepEqual(busyDelivered, [replyExchange.id]);
  assert.equal(
    ledger.get("delivery", replyExchange.deliveryId).phase,
    "delivered",
  );
  assert.equal(
    ledger.get("delivery", busyExchange.deliveryId).phase,
    "waiting",
  );
  assert.equal(ledger.attempts(busyExchange.deliveryId).length, 0);

  for (let i = 0; i < 5; i++) await engine.pump();

  assert.equal(
    ledger.get("delivery", archivedExchange.deliveryId).revision,
    archivedRev1,
  );
  assert.equal(
    ledger.get("delivery", reconcileExchange.deliveryId).revision,
    reconcileRev1,
  );
  assert.equal(
    ledger.evidence(reconcileExchange.deliveryId).length,
    evidenceCount1,
  );
  assert.equal(
    ledger.get(
      "evidence_case",
      ledger.get("exchange", reconcileExchange.id).evidenceId,
    ).evidenceVersion,
    caseVer1,
  );
  assert.equal(ledger.attempts(busyExchange.deliveryId).length, 0);

  let targetedReads = 0;
  const origRead = adapter.readThread;
  adapter.readThread = async (threadId) => {
    targetedReads++;
    return origRead(threadId);
  };
  await engine.pump(bindingId("target", "busy-thread"));
  assert.equal(targetedReads, 1);

  reconcileOutcome = { status: "delivered", evidence: { itemId: "found" } };
  await engine.pump(bindingId("target", "reconcile-thread"));
  assert.equal(
    ledger.get("delivery", reconcileExchange.deliveryId).phase,
    "delivered",
  );
  assert.equal(
    ledger.evidence(reconcileExchange.deliveryId).length,
    evidenceCount1 + 1,
  );
});

test("work-views reader queries active work without loading unrelated evidence_case bloat", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memory-bounds-work-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "exchange.sqlite");
  const ledger = await openExchangeLedger(ledgerPath);
  t.after(() => ledger.close());
  const runtimeId = ledger.registerRuntime({
    id: "codex",
    type: "codex",
    url: "ws://127.0.0.1:8765",
    dataDir: root,
  });
  const owner = bindingId(runtimeId, "parent-thread");
  ledger.atomic(() => {
    for (let i = 0; i < 500; i++)
      ledger.openCase(`evidence:bulk-${i}`, `Bulk case ${i}`, {});
  });
  const exchange = ledger.admit({
    from: { runtimeId, threadId: "parent-thread" },
    to: { runtimeId, threadId: "child-thread" },
    namespace: "ask.request",
    key: "req-1",
    body: "work",
    required: ["message.accept"],
    layers,
    workVisible: true,
    delegated: true,
  });
  assert.equal(ledger.get("task", exchange.taskId).owner, owner);
  const readActivity = createWorkActivityReader(ledgerPath);
  const active = await readActivity();
  assert.deepEqual(active, [
    { threadId: "parent-thread", sourceRuntime: runtimeId },
  ]);
});

test("cliIdentity streams file hashing and invalidates cache when binary changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memory-bounds-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "fake-agy");
  let runs = 0;
  const counterFile = join(root, "runs");
  const script = (ver) =>
    `#!/bin/sh\necho x >> "${counterFile}"\necho "agy ${ver}"\n`;
  await writeFile(bin, script("1.2.3"));
  await chmod(bin, 0o700);
  const first = await cliIdentity(() => Promise.resolve(bin));
  const second = await cliIdentity(() => Promise.resolve(bin));
  assert.deepEqual(second, first);
  assert.equal(
    first.hash,
    createHash("sha256").update(script("1.2.3")).digest("hex"),
  );
  const { readFile } = await import("node:fs/promises");
  runs = (await readFile(counterFile, "utf8")).trim().split("\n").length;
  assert.equal(runs, 1, "unchanged binary should hit stat-verified cache");

  await delay(20);
  await writeFile(bin, script("1.2.4"));
  const updated = await cliIdentity(() => Promise.resolve(bin));
  assert.equal(updated.version, "1.2.4");
  assert.notEqual(updated.hash, first.hash);

  const meta = await nativeBinaryIdentity(bin);
  assert.equal(meta.hash, updated.hash);
  assert.equal(meta.path, updated.realpath);
});

test("synced Exchange client skips redundant periodic verify calls until state changes or retry is requested", async () => {
  const root = await mkdtemp(join(tmpdir(), "memory-bounds-verify-"));
  const config = readConfig({
    CLAUDEX_WEB_CONFIG_DIR: root,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    DEFAULT_CWD: root,
  });
  const settings = createBackendConfiguration(config);
  await settings.save({ id: "codex", type: "codex", enabled: false });
  const target = await publishTarget(config);
  const location = exchangeServiceLocation(root);
  await privateDirectory(location.directory);
  const synced = Promise.withResolvers();
  const sockets = new Set();
  let verifyCalls = 0;
  let claudePid = 1001;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    receiveIpc(socket, (packet) => {
      if (packet.method === "snapshot") {
        sendIpc(socket, {
          id: packet.id,
          result: {
            pid: process.pid,
            revision: target.payload.revision,
            deployment: {
              generation: target.generation,
              integrity: target.integrity,
            },
            ipcVersion: 1,
            handoffProtocol: 1,
            state: {
              method: "lan/state",
              params: {
                ready: true,
                backends: [
                  {
                    id: "claude",
                    enabled: true,
                    ready: true,
                    runtime: { pid: claudePid },
                  },
                ],
              },
            },
            maintenance: { method: "lan/state", params: {} },
          },
        });
        return;
      }
      if (packet.method === "verify") {
        verifyCalls++;
        sendIpc(socket, { id: packet.id, result: { claude: true } });
      }
    });
  });
  await new Promise((resolve) => server.listen(location.socket, resolve));
  await chmod(location.socket, 0o600);
  const replies = new Map();
  const client = createExchangeServiceClient({
    config,
    version: {},
    send: (_client, packet) => replies.set(packet.id, packet.result),
    broadcast: (event) => {
      if (
        event.method === "lan/updates/state" &&
        event.params.phase === "synced"
      )
        synced.resolve();
    },
  });
  try {
    await client.connect();
    await synced.promise;
    assert.equal(verifyCalls, 1);
    for (const socket of sockets)
      sendIpc(socket, {
        event: {
          method: "lan/state",
          params: {
            ready: true,
            backends: [
              {
                id: "claude",
                enabled: true,
                ready: true,
                runtime: { pid: claudePid },
              },
            ],
          },
        },
      });
    await delay(100);
    assert.equal(verifyCalls, 1, "unchanged synced state must not re-verify");

    await client.receive({}, { id: 1, method: "lan/updates/retry" });
    assert.equal(verifyCalls, 2, "explicit retry must re-verify");

    claudePid = 1002;
    for (const socket of sockets)
      sendIpc(socket, {
        event: {
          method: "lan/state",
          params: {
            ready: true,
            backends: [
              {
                id: "claude",
                enabled: true,
                ready: true,
                runtime: { pid: claudePid },
              },
            ],
          },
        },
      });
    await delay(100);
    assert.equal(verifyCalls, 3, "backend worker PID change must re-verify");
  } finally {
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
