import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  setTimeout as delay,
  setImmediate as immediate,
} from "node:timers/promises";
import { openExchangeMessageStore } from "../src/exchange/message-store.mjs";

const layers = Object.fromEntries(
  ["target", "session", "task", "entry"].map((key) => [
    key,
    { source: key, version: 1, allow: ["message.accept"] },
  ]),
);

// Use the live store's wake entry with a private SQLite ledger and native gates.
async function fixture(t, adapter) {
  const root = await mkdtemp(join(tmpdir(), "exchange-rescan-"));
  const store = await openExchangeMessageStore(
    root,
    new Map([["fixture", { enabled: true, getAdapter: () => adapter }]]),
    { retryMs: 60000 },
  );
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  await immediate();
  const { ledger } = store;
  const generation = ledger.generation("fixture", "connection");
  let scans = 0;
  const pendingExchanges = ledger.pendingExchanges;
  ledger.pendingExchanges = (onlyBinding) => {
    scans++;
    return pendingExchanges(onlyBinding);
  };
  let sequence = 0;
  function admit(to, { reconcile = true, replyTo } = {}) {
    const exchange = ledger.admit({
      from: { runtimeId: "fixture", threadId: "sender" },
      to: { runtimeId: "fixture", threadId: to },
      namespace: "fixture",
      key: String(sequence++),
      body: "isolated rescan request",
      layers,
      required: ["message.accept"],
      replyTo,
    });
    if (reconcile) {
      const attempt = ledger.claim(exchange.deliveryId, generation);
      ledger.observe(exchange.deliveryId, attempt, "reconcile_pending", {
        status: "unknown",
      });
    }
    return exchange;
  }
  return {
    store,
    ledger,
    admit,
    phase: (exchange) => ledger.get("delivery", exchange.deliveryId).phase,
    scans: () => scans,
  };
}

async function settle() {
  for (let i = 0; i < 10; i++) await immediate();
}

test("two overlapping pumps with two unknown recipients stop after four scans", async (t) => {
  const calls = new Map();
  const f = await fixture(t, {
    async reconcile(envelope) {
      const id = envelope.to.threadId;
      calls.set(id, (calls.get(id) ?? 0) + 1);
      await immediate();
      return { status: "unknown" };
    },
  });
  f.admit("A");
  f.admit("B");
  await Promise.all([f.store.wake(), f.store.wake()]);
  await delay(100);
  assert.equal(f.scans(), 4);
  assert.deepEqual([...calls.values()], [2, 2]);
  await delay(100);
  assert.equal(f.scans(), 4);
});

test("sixteen recipients coalesce two hundred overlapping store wakes and stay serial per recipient", async (t) => {
  const gate = Promise.withResolvers();
  const active = new Set();
  const calls = new Map();
  let peak = 0;
  const f = await fixture(t, {
    async reconcile(envelope) {
      const id = envelope.to.threadId;
      assert(!active.has(id));
      active.add(id);
      peak = Math.max(peak, active.size);
      calls.set(id, (calls.get(id) ?? 0) + 1);
      await gate.promise;
      await immediate();
      active.delete(id);
      return { status: "unknown" };
    },
  });
  t.after(() => gate.resolve());
  for (let i = 0; i < 16; i++) f.admit("receiver-" + i);
  const first = f.store.wake();
  const wakes = Array.from({ length: 200 }, () => f.store.wake());
  assert.equal(peak, 16);
  gate.resolve();
  await Promise.all([first, ...wakes]);
  await delay(100);
  assert.equal(f.scans(), 217);
  assert.deepEqual([...calls.values()], Array(16).fill(2));
  await delay(100);
  assert.equal(f.scans(), 217);
});

test("a rescan reads newly admitted messages and preserves reply priority", async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const submitted = [];
  const f = await fixture(t, {
    readThread: async () => ({}),
    async deliver(envelope) {
      submitted.push(envelope.id);
      if (submitted.length === 1) {
        entered.resolve();
        await gate.promise;
      }
      return { status: "delivered" };
    },
  });
  t.after(() => gate.resolve());
  const original = f.admit("receiver", { reconcile: false });
  const first = f.store.wake();
  await entered.promise;
  const normal = f.admit("receiver", { reconcile: false });
  const reply = f.admit("receiver", { reconcile: false, replyTo: original.id });
  const second = f.store.wake();
  gate.resolve();
  await Promise.all([first, second]);
  await settle();
  assert.deepEqual(submitted, [original.id, reply.id, normal.id]);
  assert.equal(f.scans(), 3);
  assert.equal(f.phase(normal), "delivered");
});

test("a wake during an archived read resumes waiting work and the following message", async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let archived = true;
  const submitted = [];
  const f = await fixture(t, {
    async readThread() {
      const snapshot = { archived };
      if (archived) {
        entered.resolve();
        await gate.promise;
      }
      return snapshot;
    },
    async deliver(envelope) {
      submitted.push(envelope.id);
      return { status: "delivered" };
    },
  });
  t.after(() => gate.resolve());
  const original = f.admit("receiver", { reconcile: false });
  const following = f.admit("receiver", { reconcile: false });
  const first = f.store.wake();
  await entered.promise;
  archived = false;
  const second = f.store.wake();
  gate.resolve();
  await Promise.all([first, second]);
  await settle();
  assert.deepEqual(submitted, [original.id, following.id]);
  assert.equal(f.phase(original), "delivered");
  assert.equal(f.scans(), 3);
});

test("a late receipt wake reconciles again without another submission", async (t) => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const f = await fixture(t, {
    async reconcile() {
      calls++;
      if (calls === 1) {
        await gate.promise;
        return { status: "unknown" };
      }
      return { status: "delivered", evidence: { itemId: "fixture-receipt" } };
    },
    deliver: () => assert.fail("reconciliation must precede submission"),
  });
  t.after(() => gate.resolve());
  const exchange = f.admit("receiver");
  const first = f.store.wake();
  const second = f.store.wake();
  gate.resolve();
  await Promise.all([first, second]);
  await settle();
  assert.equal(calls, 2);
  assert.equal(f.phase(exchange), "delivered");
  assert.equal(f.ledger.attempts(exchange.deliveryId).length, 1);
});

test("an external wake during a rescan requests exactly one more pass", async (t) => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
  const entered = Array.from({ length: 3 }, () => Promise.withResolvers());
  let calls = 0;
  const f = await fixture(t, {
    async reconcile() {
      const index = calls++;
      assert(index < 3, "internal rescans must not generate more work");
      entered[index].resolve();
      await gates[index].promise;
      return { status: "unknown" };
    },
  });
  t.after(() => gates.forEach((gate) => gate.resolve()));
  f.admit("receiver");
  const first = f.store.wake();
  await entered[0].promise;
  const second = f.store.wake();
  gates[0].resolve();
  await entered[1].promise;
  const third = f.store.wake();
  gates[1].resolve();
  await entered[2].promise;
  gates[2].resolve();
  await Promise.all([first, second, third]);
  await settle();
  assert.equal(calls, 3);
  assert.equal(f.scans(), 5);
});

for (const mode of ["unknown", "waiting", "offline", "error"]) {
  test(`overlapping wakes stop after one rescan when ${mode}`, async (t) => {
    let calls = 0;
    const errors = [];
    // The engine captures its reporter when the store opens.
    t.mock.method(console, "error", (error) => errors.push(error));
    const f = await fixture(
      t,
      mode === "offline"
        ? null
        : {
            async reconcile() {
              calls++;
              await immediate();
              if (mode === "error")
                throw new Error("fixture reconciliation error");
              return mode === "waiting"
                ? { status: "deferred" }
                : { status: "unknown" };
            },
          },
    );
    const exchange = f.admit("receiver");
    await Promise.all([f.store.wake(), f.store.wake()]);
    await settle();
    assert.equal(f.scans(), 3);
    assert.equal(calls, mode === "offline" ? 0 : 2);
    assert.equal(
      f.phase(exchange),
      mode === "waiting" ? "waiting" : "reconcile_pending",
    );
    assert.equal(errors.length, mode === "error" ? 2 : 0);
  });
}

test("close waits for active reconciliation and fences its queued rescan", async (t) => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const f = await fixture(t, {
    async reconcile() {
      calls++;
      await gate.promise;
      return { status: "unknown" };
    },
  });
  t.after(() => gate.resolve());
  f.admit("receiver");
  const first = f.store.wake();
  const second = f.store.wake();
  const closing = f.store.engine.close();
  gate.resolve();
  await Promise.all([first, second, closing]);
  await settle();
  assert.equal(calls, 1);
  assert.equal(f.scans(), 2);
  await f.store.wake();
  assert.equal(f.scans(), 2);
});

test("an unchanged archived recipient keeps following messages waiting until a new wake", async (t) => {
  let archived = true;
  const submitted = [];
  const f = await fixture(t, {
    readThread: async () => ({ archived }),
    async deliver(envelope) {
      submitted.push(envelope.id);
      return { status: "delivered" };
    },
  });
  const original = f.admit("receiver", { reconcile: false });
  const following = f.admit("receiver", { reconcile: false });
  await Promise.all([f.store.wake(), f.store.wake()]);
  await settle();
  assert.deepEqual(submitted, []);
  assert.equal(f.phase(original), "waiting");
  assert.equal(f.phase(following), "pending");
  assert.equal(f.scans(), 3);
  archived = false;
  await f.store.wake();
  assert.deepEqual(submitted, [original.id, following.id]);
});

test("a new wake recovers after reconciliation errors without retrying submission", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (error) => errors.push(error));
  let failing = true;
  const f = await fixture(t, {
    async reconcile() {
      await immediate();
      if (failing) throw new Error("fixture transient failure");
      return { status: "delivered" };
    },
    deliver: () => assert.fail("must reconcile the previous attempt"),
  });
  const exchange = f.admit("receiver");
  await Promise.all([f.store.wake(), f.store.wake()]);
  await settle();
  assert.equal(errors.length, 2);
  assert.equal(f.scans(), 3);
  failing = false;
  await f.store.wake();
  assert.equal(f.phase(exchange), "delivered");
  assert.equal(f.ledger.attempts(exchange.deliveryId).length, 1);
});

test("a queued rescan yields to a newer external scan of the same recipient", async (t) => {
  const gates = Array.from({ length: 2 }, () => Promise.withResolvers());
  let calls = 0;
  const f = await fixture(t, {
    async reconcile() {
      const index = calls++;
      assert(
        index < 2,
        "the older rescan is already covered by the newer scan",
      );
      await gates[index].promise;
      return { status: "unknown" };
    },
  });
  t.after(() => gates.forEach((gate) => gate.resolve()));
  f.admit("receiver");
  const first = f.store.wake();
  const second = f.store.wake();
  gates[0].resolve();
  await Promise.all([first, second]);
  // finally has queued setImmediate; this external scan starts before it runs.
  const newer = f.store.wake();
  await immediate();
  gates[1].resolve();
  await newer;
  await settle();
  assert.equal(calls, 2);
  assert.equal(f.scans(), 4);
});
