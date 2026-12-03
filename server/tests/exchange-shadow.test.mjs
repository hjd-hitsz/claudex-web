import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openConversationStore } from "../../tests/helpers/legacy-conversation-store.mjs";
import { openExchangeShadow } from "../src/exchange/store.mjs";
import {
  importConversationLedger,
  importDelegationLedger,
} from "../src/exchange/import-legacy.mjs";
import { bindingId } from "../src/exchange/identity.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "exchange-shadow-"));
  const path = join(root, "shadow.sqlite");
  const shadow = await openExchangeShadow(path);
  t.after(async () => {
    shadow.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, path, shadow };
}
const address = (runtimeId) => ({
  runtimeId,
  threadId: "same-native-id",
  cwd: "/fixture",
  title: "Fixture",
});
const ledger = (sourceRuntime = "runtime-a") => ({
  sessions: {
    parent: { id: "parent", nativeId: "agy-native", archived: true },
  },
  tasks: {
    task: {
      id: "task",
      parentId: "parent",
      sourceRuntime,
      scope: "research",
      status: "unknown",
      executor: { runtimeId: "executor", threadId: "native-executor" },
      steps: [
        { id: "step", request: "Inspect", acceptedAt: 1, turnId: "turn" },
      ],
    },
  },
  receipts: {
    request: {
      taskId: "task",
      input: { request: "Inspect", request_id: "same-key" },
    },
  },
  notices: {
    "step:result": {
      id: "step:result",
      taskId: "task",
      stepId: "step",
      status: "uncertain",
      kind: "result",
    },
  },
});

test("SQLite import is read-only, idempotent across reopening, and message Tasks stay out of work views", async (t) => {
  const { root, shadow, path } = await fixture(t);
  const original = await openConversationStore(join(root, "messages"));
  const message = original.insert(
    "key",
    null,
    address("runtime-a"),
    address("runtime-b"),
    "Fixture",
    true,
  );
  original.claim(message);
  original.close();
  const source = join(root, "messages/messages.sqlite");
  const before = await readFile(source);
  assert.deepEqual(await importConversationLedger(shadow, source), {
    imported: 1,
    skipped: 0,
  });
  assert.deepEqual(await readFile(source), before);
  assert.deepEqual(await importConversationLedger(shadow, source), {
    imported: 0,
    skipped: 1,
  });
  const data = shadow.snapshot();
  assert.equal(data.runtime.length, 2);
  assert.equal(data.generation.length, 2);
  assert(data.generation.every(({ kind }) => kind === "legacy_snapshot"));
  assert.equal(data.binding.length, 2);
  assert.equal(data.delivery[0].phase, "reconcile_pending");
  assert.equal(data.evidence_case[0].phase, "open");
  assert.equal(data.interaction[0].phase, "waiting_peer");
  assert.equal(shadow.tasks("messages").length, 1);
  assert.deepEqual(shadow.tasks("tasks"), []);
  assert.deepEqual(shadow.tasks("subagents"), []);
  assert.deepEqual(data.execution_work, []);
  const reopened = await openExchangeShadow(path);
  try {
    assert.deepEqual(await importConversationLedger(reopened, source), {
      imported: 0,
      skipped: 1,
    });
  } finally {
    reopened.close();
  }
  const reader = new DatabaseSync(source, { readOnly: true });
  try {
    assert.equal(
      reader.prepare("SELECT status FROM messages").get().status,
      "dispatching",
    );
  } finally {
    reader.close();
  }
});

test("same native IDs and request keys are isolated by runtime, including connection generations", async (t) => {
  const { root, shadow } = await fixture(t);
  const original = await openConversationStore(join(root, "messages"));
  for (const runtime of ["runtime-a", "runtime-b"])
    original.insert(
      "same-key",
      null,
      address(runtime),
      address("receiver"),
      runtime,
    );
  original.close();
  await importConversationLedger(
    shadow,
    join(root, "messages/messages.sqlite"),
  );
  const data = shadow.snapshot();
  assert.equal(data.exchange.length, 2);
  assert.notEqual(
    bindingId("runtime-a", "same-native-id"),
    bindingId("runtime-b", "same-native-id"),
  );
  const one = shadow.generation("runtime-a", "connection-1");
  assert.equal(shadow.generation("runtime-a", "connection-1"), one);
  assert.notEqual(shadow.generation("runtime-a", "connection-2"), one);
  assert.notEqual(shadow.generation("runtime-b", "connection-1"), one);
  assert.equal(
    new Set(
      data.aliases
        .filter(({ namespace }) => namespace === "thread_chat.request")
        .map(({ target_id }) => target_id),
    ).size,
    2,
  );
});

for (const format of ["agy_json", "native_json"]) {
  test(`${format}: steps, request aliases, native binding and independent state dimensions survive repeated import`, async (t) => {
    const { root, shadow } = await fixture(t);
    const source = join(root, "state.json");
    const data = ledger(format === "agy_json" ? undefined : "runtime-a");
    if (format === "agy_json") delete data.tasks.task.sourceRuntime;
    await writeFile(source, JSON.stringify(data));
    const before = await readFile(source);
    assert.deepEqual(
      await importDelegationLedger(shadow, source, {
        format,
        runtimeId: "runtime-a",
      }),
      { imported: 1, skipped: 0 },
    );
    const first = shadow.snapshot();
    assert.equal(first.execution_work[0].phase, "closed_unresolved");
    assert(first.evidence_case.every(({ phase }) => phase === "open"));
    assert.equal(first.exchange.length, 2);
    assert.equal(first.task.length, 1);
    assert.equal(
      first.aliases.filter(({ namespace }) => namespace === "ask.request")
        .length,
      1,
    );
    assert.equal(shadow.tasks("subagents").length, 1);
    if (format === "agy_json")
      assert.equal(
        first.binding.find(({ threadId }) => threadId === "parent").nativeId,
        "agy-native",
      );
    assert.deepEqual(
      await importDelegationLedger(shadow, source, {
        format,
        runtimeId: "runtime-a",
      }),
      { imported: 0, skipped: 1 },
    );
    assert.deepEqual(shadow.snapshot(), first);
    assert.deepEqual(await readFile(source), before);
    data.tasks.task.status = "completed";
    data.notices["step:result"].status = "delivered";
    await writeFile(source, JSON.stringify(data));
    await importDelegationLedger(shadow, source, {
      format,
      runtimeId: "runtime-a",
    });
    assert.equal(shadow.snapshot().execution_work[0].phase, "completed");
    assert.equal(shadow.snapshot().exchange.length, 2);
  });
}

test("JSON identical task/step/request IDs in different runtimes stay separate", async (t) => {
  const { root, shadow } = await fixture(t);
  for (const runtime of ["runtime-a", "runtime-b"]) {
    const source = join(root, runtime + ".json");
    await writeFile(source, JSON.stringify(ledger(runtime)));
    await importDelegationLedger(shadow, source, { format: "native_json" });
  }
  const data = shadow.snapshot();
  assert.equal(data.task.length, 2);
  assert.equal(data.exchange.length, 4);
  assert.equal(
    data.aliases.filter(({ namespace }) => namespace === "ask.request").length,
    2,
  );
});

test("unsupported states and alias conflicts roll back the entire snapshot", async (t) => {
  const { root, shadow } = await fixture(t);
  const source = join(root, "state.json");
  const data = ledger();
  data.notices["step:result"].status = "new-unsupported-state";
  await writeFile(source, JSON.stringify(data));
  await assert.rejects(
    importDelegationLedger(shadow, source, { format: "native_json" }),
    /Unsupported legacy delivery/,
  );
  assert.deepEqual(shadow.snapshot().observations, []);
  assert.deepEqual(shadow.snapshot().task, []);
  data.notices = {};
  data.tasks.other = {
    ...data.tasks.task,
    id: "other",
    steps: [{ id: "other-step", request: "Different" }],
  };
  data.receipts.other = {
    taskId: "other",
    input: { request: "Different", request_id: "same-key" },
  };
  await writeFile(source, JSON.stringify(data));
  await assert.rejects(
    importDelegationLedger(shadow, source, { format: "native_json" }),
    /Conflicting request alias/,
  );
  assert.deepEqual(shadow.snapshot().exchange, []);
});

test("shadow opening rejects a legacy database without changing it", async (t) => {
  const { root } = await fixture(t);
  const original = await openConversationStore(join(root, "messages"));
  original.close();
  const source = join(root, "messages/messages.sqlite");
  const before = await readFile(source);
  await assert.rejects(openExchangeShadow(source), /outside the shadow schema/);
  assert.deepEqual(await readFile(source), before);
});

test("configuration identities match legacy runtime IDs and invalid phases are rejected", async (t) => {
  const { shadow } = await fixture(t);
  const backend = {
    id: "codex",
    type: "codex",
    url: "ws://fixture:1234",
    dataDir: "/fixture",
  };
  const one = shadow.runtime(backend);
  assert.equal(one.length, 32);
  assert.equal(shadow.runtime(backend), one);
  assert.notEqual(shadow.runtime({ ...backend, dataDir: "/other" }), one);
  assert.throws(
    () => shadow.put("delivery", { id: "invalid", phase: "unknown" }),
    /Invalid fact phase/,
  );
});

test("native receipts retain call aliases and approval is independent from execution", async (t) => {
  const { root, shadow } = await fixture(t);
  const source = join(root, "state.json");
  const data = ledger();
  data.tasks.task.status = "waiting";
  data.tasks.task.request = {
    localId: "approval",
    native: { id: 2, method: "item/commandExecution/requestApproval" },
  };
  data.receipts['["parent","runtime-a","turn","call"]'] = data.receipts.request;
  await writeFile(source, JSON.stringify(data));
  await importDelegationLedger(shadow, source, { format: "native_json" });
  const snapshot = shadow.snapshot();
  assert.equal(snapshot.execution_work[0].phase, "running");
  assert.equal(
    snapshot.interaction.find(({ phase }) => phase === "waiting_approval")
      .phase,
    "waiting_approval",
  );
  assert.equal(
    snapshot.aliases.filter(({ namespace }) => namespace === "ask.receipt")
      .length,
    2,
  );
});

test("same-text follow-ups preserve stable receipt aliases and add only the new step", async (t) => {
  const { root, shadow } = await fixture(t);
  const source = join(root, "state.json");
  const data = ledger();
  await writeFile(source, JSON.stringify(data));
  await importDelegationLedger(shadow, source, { format: "native_json" });
  data.tasks.task.steps.push({
    id: "step-two",
    request: "Inspect",
    turnId: "turn-two",
  });
  data.receipts.next = {
    taskId: "task",
    input: { request: "Inspect", request_id: "follow-up" },
  };
  await writeFile(source, JSON.stringify(data));
  await importDelegationLedger(shadow, source, { format: "native_json" });
  assert.equal(shadow.snapshot().exchange.length, 3);
  assert.equal(shadow.snapshot().task.length, 1);
  assert.equal(
    shadow
      .snapshot()
      .aliases.filter(({ namespace }) => namespace === "ask.request").length,
    2,
  );
});
