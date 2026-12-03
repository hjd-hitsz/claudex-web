import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openExchangeLedger } from "../src/exchange/ledger.mjs";
import { createDeliveryEngine } from "../src/exchange/delivery.mjs";
import { snapshotPolicy } from "../src/exchange/policy.mjs";

const layers = Object.fromEntries(
  ["target", "session", "task", "entry"].map((key) => [
    key,
    { source: key, version: 1, allow: ["message.accept"] },
  ]),
);
const request = (key = "fixture", runtime = "source") => ({
  from: { runtimeId: runtime, threadId: "same-name" },
  to: { runtimeId: "target", threadId: "same-name" },
  namespace: "fixture",
  key,
  body: "isolated request",
  required: ["message.accept"],
  layers,
});
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "exchange-delivery-"));
  let ledger = await openExchangeLedger(join(root, "ledger.sqlite"));
  const generation = ledger.generation("target", "connection-1");
  t.after(async () => {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    get ledger() {
      return ledger;
    },
    generation,
    async reopen() {
      ledger.close();
      ledger = await openExchangeLedger(join(root, "ledger.sqlite"));
    },
  };
}

test("four layers intersect and snapshots survive reopening without granting missing capabilities", async (t) => {
  const f = await fixture(t);
  const policy = snapshotPolicy({
    ...layers,
    task: { ...layers.task, allow: [] },
  });
  assert.deepEqual(policy.allow, []);
  assert.throws(
    () =>
      f.ledger.admit({ ...request(), layers: { ...layers, session: null } }),
    /Missing policy/,
  );
  assert.throws(
    () =>
      f.ledger.admit({
        ...request(),
        layers: { ...layers, task: { ...layers.task, allow: [] } },
      }),
    /capability denied/,
  );
  assert.equal(f.ledger.all("exchange").length, 0);
  const exchange = f.ledger.admit(request());
  await f.reopen();
  assert.deepEqual(
    f.ledger.get("exchange", exchange.id).contract.policySnapshot,
    snapshotPolicy(layers),
  );
  assert.equal(f.ledger.tasks("messages").length, 1);
  assert.deepEqual(f.ledger.tasks("tasks"), []);
  assert.deepEqual(f.ledger.tasks("subagents"), []);
  assert.equal(f.ledger.all("execution_work").length, 0);
});

test("runtime identity isolates same-named sessions; duplicate requests reuse identity; conflicts roll back", async (t) => {
  const f = await fixture(t);
  const first = f.ledger.admit(request());
  assert.deepEqual(f.ledger.admit(request()), first);
  const other = f.ledger.admit(request("fixture", "another-instance"));
  assert.notEqual(first.id, other.id);
  assert.throws(
    () => f.ledger.admit({ ...request(), body: "conflicting body" }),
    /Conflicting/,
  );
  assert.equal(f.ledger.all("exchange").length, 2);
});

test("archived target waits without submitting, then resumes with the frozen policy", async (t) => {
  const f = await fixture(t);
  let archived = true;
  let submissions = 0;
  const adapter = {
    readThread: async () => ({ archived }),
    deliver: async () => {
      submissions++;
      return { status: "delivered", evidence: { itemId: "native-receipt" } };
    },
  };
  const engine = createDeliveryEngine({
    ledger: f.ledger,
    adapterFor: () => adapter,
    generationFor: () => f.generation,
  });
  t.after(() => engine.close());
  const exchange = f.ledger.admit(request());
  await engine.pump();
  assert.equal(f.ledger.get("delivery", exchange.deliveryId).phase, "waiting");
  assert.equal(submissions, 0);
  archived = false;
  await engine.pump();
  assert.equal(
    f.ledger.get("delivery", exchange.deliveryId).phase,
    "delivered",
  );
  assert.equal(submissions, 1);
  assert.equal(f.ledger.attempts(exchange.deliveryId).length, 1);
});

test("response loss reconciles after restart before any repeat submission", async (t) => {
  const f = await fixture(t);
  const exchange = f.ledger.admit(request());
  const attempt = f.ledger.claim(exchange.deliveryId, f.generation);
  assert(attempt);
  await f.reopen();
  assert.equal(f.ledger.recover(), 1);
  let submissions = 0;
  let reconciliations = 0;
  const adapter = {
    reconcile: async (_envelope, receipt) => {
      assert.equal(receipt.persistentTracking, true);
      reconciliations++;
      return { status: "delivered", evidence: { itemId: "recovered-native" } };
    },
    deliver: async () => {
      submissions++;
      assert.fail("must reconcile first");
    },
  };
  const engine = createDeliveryEngine({
    ledger: f.ledger,
    adapterFor: () => adapter,
    generationFor: () => f.generation,
  });
  t.after(() => engine.close());
  await engine.pump();
  assert.equal(reconciliations, 1);
  assert.equal(submissions, 0);
  assert.equal(
    f.ledger.get("delivery", exchange.deliveryId).phase,
    "delivered",
  );
});

test("explicit unresolved close fences late receipts and requires initiator identity", async (t) => {
  const f = await fixture(t);
  const exchange = f.ledger.admit(request());
  const attempt = f.ledger.claim(exchange.deliveryId, f.generation);
  const engine = createDeliveryEngine({
    ledger: f.ledger,
    adapterFor: () => null,
    generationFor: () => f.generation,
  });
  t.after(() => engine.close());
  assert.throws(
    () => engine.closeUnresolved(exchange.id, request().to),
    /initiator/,
  );
  engine.closeUnresolved(exchange.id, request().from);
  const closed = f.ledger.get("delivery", exchange.deliveryId);
  f.ledger.observe(exchange.deliveryId, attempt, "delivered", {
    itemId: "late-native-receipt",
  });
  assert.deepEqual(f.ledger.get("delivery", exchange.deliveryId), closed);
  assert.equal(f.ledger.evidence(exchange.deliveryId).length, 1);
  await f.reopen();
  assert.deepEqual(f.ledger.get("delivery", exchange.deliveryId), closed);
});

test("an obsolete attempt adds evidence without overwriting a newer attempt", async (t) => {
  const f = await fixture(t);
  const exchange = f.ledger.admit(request());
  const first = f.ledger.claim(exchange.deliveryId, f.generation);
  f.ledger.observe(exchange.deliveryId, first, "waiting", {
    reason: "busy before submission",
  });
  f.ledger.transition(exchange.deliveryId, "pending");
  const second = f.ledger.claim(
    exchange.deliveryId,
    f.ledger.generation("target", "connection-2"),
  );
  f.ledger.observe(exchange.deliveryId, first, "delivered", {
    itemId: "late-old-generation",
  });
  assert.equal(
    f.ledger.get("delivery", exchange.deliveryId).attemptId,
    second.id,
  );
  assert.equal(
    f.ledger.get("delivery", exchange.deliveryId).phase,
    "submitting",
  );
  assert.throws(
    () =>
      f.ledger.observe(
        exchange.deliveryId,
        { ...second, generationId: "forged" },
        "delivered",
        {},
      ),
    /identity mismatch/,
  );
  f.ledger.observe(exchange.deliveryId, second, "delivered", {
    itemId: "current-generation",
  });
  assert.equal(
    f.ledger.get("delivery", exchange.deliveryId).phase,
    "delivered",
  );
});

test("one recipient serializes concurrent pumps and only one writer owns a cutover", async (t) => {
  const f = await fixture(t);
  const release = Promise.withResolvers();
  let submissions = 0;
  const adapter = {
    readThread: async () => ({}),
    deliver: async () => {
      submissions++;
      await release.promise;
      return { status: "delivered" };
    },
  };
  const engine = createDeliveryEngine({
    ledger: f.ledger,
    adapterFor: () => adapter,
    generationFor: () => f.generation,
  });
  t.after(() => engine.close());
  f.ledger.admit(request());
  const first = engine.pump();
  const second = engine.pump();
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(submissions, 1);
  f.ledger.cutover("source-obligation", "exchange-service", {
    rollbackUntil: "fixture-deadline",
  });
  assert.throws(
    () => f.ledger.cutover("source-obligation", "legacy-service", {}),
    /another writer/,
  );
});
