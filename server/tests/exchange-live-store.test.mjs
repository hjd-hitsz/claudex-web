import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openConversationStore } from "../../tests/helpers/legacy-conversation-store.mjs";
import { createConversationManager } from "../src/conversation-manager/manager.mjs";
import { openExchangeMessageStore } from "../src/exchange/message-store.mjs";
import { openExchangeLedger } from "../src/exchange/ledger.mjs";
import { createExecutionAdmission } from "../src/exchange/execution-admission.mjs";
import { runtimeIdentity } from "../src/conversation-manager/address.mjs";

async function root(t) {
  const path = await mkdtemp(join(tmpdir(), "exchange-live-store-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("legacy messages import with exact IDs, unchanged source bytes, durable attempts and read-only shadow reconciliation", async (t) => {
  const path = await root(t);
  const directory = join(path, "conversation-manager");
  const old = await openConversationStore(directory);
  const sender = { runtimeId: "source", threadId: "sender", title: "source" };
  const receiver = {
    runtimeId: "receiver",
    threadId: "receiver",
    title: "receiver",
  };
  const pending = old.insert(
    "legacy-first",
    null,
    sender,
    receiver,
    "before submission",
  );
  const interrupted = old.insert(
    "legacy-second",
    null,
    sender,
    receiver,
    "response lost",
  );
  old.claim(interrupted);
  const originalKey = Buffer.from(old.gatewayKey);
  old.close();
  const sourcePath = join(directory, "messages.sqlite");
  const before = await readFile(sourcePath);
  const live = await openExchangeMessageStore(directory, new Map());
  try {
    assert.equal(live.get(pending.id).dimensions.delivery.phase, "pending");
    assert.equal(
      live.get(interrupted.id).dimensions.delivery.phase,
      "reconcile_pending",
    );
    assert.equal(
      live.ledger.attempts(live.get(interrupted.id).dimensions.delivery.id)
        .length,
      1,
    );
    assert.deepEqual(Buffer.from(live.gatewayKey), originalKey);
    assert.deepEqual(await readFile(sourcePath), before);
    const legacyRead = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      assert.equal(
        legacyRead
          .prepare("SELECT status FROM messages WHERE id=?")
          .get(interrupted.id).status,
        "dispatching",
      );
    } finally {
      legacyRead.close();
    }
    assert.equal(live.ledger.tasks("tasks").length, 0);
  } finally {
    await live.close();
  }
  const reopened = await openExchangeMessageStore(directory, new Map());
  try {
    assert.equal(reopened.ledger.all("exchange").length, 2);
    assert.deepEqual(await readFile(sourcePath), before);
  } finally {
    await reopened.close();
  }
});

test("live manager accepts an archived recipient into waiting and lets the initiator explicitly close it", async (t) => {
  const configDir = await root(t);
  const manager = createConversationManager({
    configDir,
    storeFactory: openExchangeMessageStore,
  });
  await manager.start();
  t.after(() => manager.close());
  const backend = { id: "codex", type: "codex", dataDir: configDir };
  const bound = manager.bindBackend(backend, () => ({
    readThread: async (threadId) => ({
      threadId,
      archived: threadId === "archived",
    }),
    deliver: () => assert.fail("archived native session must not be resumed"),
  }));
  const chat = (args) =>
    bound.callConversationTool({ threadId: "sender" }, "thread_chat", args);
  const sent = await chat({
    action: "send",
    threadId: "backend:codex:archived",
    requestId: "archive-wait",
    body: "wait for restoration",
  });
  const status = await chat({ action: "status", messageId: sent.messageId });
  assert.equal(status.dimensions.delivery.phase, "waiting");
  assert.equal(status.dimensions.executionWork, null);
  await chat({ action: "stop_tracking", messageId: sent.messageId });
  assert.equal(
    (await chat({ action: "status", messageId: sent.messageId })).dimensions
      .delivery.phase,
    "closed_unresolved",
  );
  assert.equal(
    bound.conversationToolEndpoint.runtimeId,
    runtimeIdentity(backend),
  );
});

test("native execution and results share a Task, repeated admission preserves policy, and work stays outside the message inbox", async (t) => {
  const directory = await root(t);
  const ledger = await openExchangeLedger(join(directory, "ledger.sqlite"));
  t.after(() => ledger.close());
  const admission = createExecutionAdmission(ledger, () => {});
  const actor = { threadId: "parent", turnId: "native-parent-turn" };
  const task = {
    id: "native-task",
    parentId: "parent",
    target: "claude",
    scope: "research",
    selection: { model: "fixture-model" },
    status: "accepted",
    steps: [{ id: "native-step", request: "inspect isolated file" }],
  };
  const first = admission.record(
    "source",
    actor,
    { request_id: "request-1" },
    task,
  );
  assert.equal(ledger.tasks("tasks").length, 1);
  assert(!first.contract.policySnapshot.allow.includes("workspace.write"));
  task.executor = { runtimeId: "executor", threadId: "executor-session" };
  task.status = "running";
  task.steps[0].submittedAt = Date.now();
  task.steps[0].turnId = "native-executor-turn";
  ledger.projectExecution("source", task);
  assert.equal(ledger.get("delivery", first.deliveryId).phase, "delivered");
  assert.equal(
    ledger.get("execution_work", first.executionWorkId).phase,
    "running",
  );
  task.selection.model = "changed-after-admission";
  const duplicate = admission.record(
    "source",
    actor,
    { request_id: "request-1" },
    task,
  );
  assert.equal(duplicate.id, first.id);
  assert.equal(
    duplicate.contract.policySnapshot.layers.target.detail.model,
    "fixture-model",
  );
  task.status = "completed";
  ledger.projectExecution("source", task);
  await admission.result(
    {
      id: "native-result",
      from: { title: "Claude Code" },
      to: { threadId: "parent" },
      body: "native result",
    },
    task,
    { id: "native-step:result", stepId: "native-step", status: "queued" },
    "source",
  );
  const result = ledger.get("exchange", "native-result");
  assert.equal(result.taskId, first.taskId);
  assert.equal(result.executionWorkId, null);
  assert.equal(
    ledger.get("execution_work", first.executionWorkId).phase,
    "completed",
  );
  assert.equal(ledger.get("delivery", result.deliveryId).phase, "pending");
});

test("a failure before executor allocation still creates a result obligation with an explicit absent native binding", async (t) => {
  const directory = await root(t);
  const ledger = await openExchangeLedger(join(directory, "ledger.sqlite"));
  t.after(() => ledger.close());
  const admission = createExecutionAdmission(ledger, () => {});
  await admission.result(
    {
      id: "allocation-failed",
      from: { title: "Codex" },
      to: { threadId: "parent" },
      body: "executor unavailable",
    },
    { id: "failed-task", status: "failed" },
    { id: "failed-step:result", stepId: "failed-step", status: "queued" },
    "source",
  );
  const exchange = ledger.get("exchange", "allocation-failed");
  assert.equal(exchange.from, null);
  assert.equal(ledger.get("delivery", exchange.deliveryId).phase, "pending");
  assert.equal(ledger.tasks("tasks").length, 1);
});
