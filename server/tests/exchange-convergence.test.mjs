import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openExchangeLedger } from "../src/exchange/ledger.mjs";
import { observeNativeWork } from "../src/exchange/native-work.mjs";
import {
  executionPolicy,
  executionParameters,
} from "../src/exchange/policy.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "exchange-convergence-"));
  const ledger = await openExchangeLedger(join(dir, "live.sqlite"));
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  return ledger;
}
test("evidence handles partial facts, contradictions, conflict resolution and immutable conclusions with late observations", async (t) => {
  const ledger = await fixture(t);
  ledger.openCase("case", "attempt A consumed decision D", { attemptId: "A" });
  assert.equal(
    ledger.observeCase("case", { verdict: "partial" }).phase,
    "partial",
  );
  assert.equal(
    ledger.observeCase("case", { verdict: "verified", attemptId: "B" }).phase,
    "conflict",
  );
  assert.equal(
    ledger.observeCase("case", { verdict: "partial" }).phase,
    "conflict",
  );
  const closed = ledger.observeCase("case", {
    verdict: "verified",
    attemptId: "A",
    resolvesConflict: true,
  });
  ledger.observeCase("case", { verdict: "refuted", attemptId: "A" });
  assert.deepEqual(ledger.get("evidence_case", "case"), closed);
  assert(
    ledger
      .all("evidence_case")
      .some(
        (item) => item.relatedCaseId === "case" && item.phase === "conflict",
      ),
  );
  ledger.openCase("unresolved", "archive history contains input", {});
  const unresolved = ledger.closeCase("unresolved", "initiator ended tracking");
  ledger.observeCase("unresolved", { verdict: "verified" });
  assert.deepEqual(ledger.get("evidence_case", "unresolved"), unresolved);
  assert.equal(ledger.evidence("unresolved").length, 1);
});
test("work views distinguish local work, native children, delegated work and ordinary message shells", async (t) => {
  const ledger = await fixture(t);
  const backend = { id: "codex", type: "codex", url: "ws://127.0.0.1:1" };
  observeNativeWork({
    ledger,
    backend,
    threadId: "parent",
    turn: { id: "local", status: "inProgress" },
  });
  observeNativeWork({
    ledger,
    backend,
    threadId: "child",
    parentThreadId: "parent",
    turn: { id: "child-turn", status: "completed" },
  });
  const from = {
    runtimeId: ledger.registerRuntime(backend),
    threadId: "parent",
  };
  const layers = executionPolicy("research").layers;
  ledger.admit({
    from,
    to: { ...from, threadId: "peer" },
    namespace: "ask",
    key: "delegated",
    body: "work",
    work: true,
    layers,
  });
  ledger.admit({
    from,
    to: { ...from, threadId: "peer" },
    namespace: "chat",
    key: "message",
    body: "message",
    layers,
  });
  assert.equal(ledger.tasks("tasks").length, 3);
  assert.equal(ledger.tasks("subagents").length, 2);
  assert.equal(ledger.tasks("messages").length, 4);
  observeNativeWork({
    ledger,
    backend,
    threadId: "parent",
    turn: { id: "local", status: "completed" },
  });
  assert.equal(ledger.tasks("tasks").length, 3);
  assert.equal(
    ledger.all("execution_work").filter(({ phase }) => phase === "completed")
      .length,
    2,
  );
});
test("native execution parameters honor every layer and preserve model and effort selection", () => {
  const policy = executionPolicy("implementation", {
    model: "model",
    effort: "high",
  });
  policy.layers.session.allow = policy.layers.session.allow.filter(
    (value) => value !== "workspace.write",
  );
  // A fresh intersection is compiled at acceptance, then frozen for execution.
  const frozen = executionPolicy("research", {
    model: "model",
    effort: "high",
  });
  const params = executionParameters(frozen);
  assert.equal(params.thread.sandbox, "read-only");
  assert.equal(params.turn.sandboxPolicy.networkAccess, false);
  assert.deepEqual(params.selection, { model: "model", effort: "high" });
  assert.equal(params.archived, "wait");
  assert.equal(params.busy, "queue");
});

test("a receipt from a prior attempt appends to its own case and never settles a newer attempt", async (t) => {
  const ledger = await fixture(t);
  const address = { runtimeId: "runtime", threadId: "session" };
  const exchange = ledger.admit({
    from: address,
    to: { ...address, threadId: "peer" },
    namespace: "chat",
    key: "late",
    body: "fixture",
    layers: executionPolicy("research").layers,
  });
  const first = ledger.claim(exchange.deliveryId, "connection-one");
  ledger.observe(exchange.deliveryId, first, "waiting", { safeToRetry: true });
  ledger.transition(exchange.deliveryId, "pending");
  const second = ledger.claim(exchange.deliveryId, "connection-two");
  const currentCase = ledger.get("exchange", exchange.id).evidenceId;
  ledger.observe(exchange.deliveryId, first, "delivered", {
    source: "late-native-receipt",
  });
  assert.equal(
    ledger.get("delivery", exchange.deliveryId).attemptId,
    second.id,
  );
  assert.equal(ledger.get("delivery", exchange.deliveryId).phase, "submitting");
  assert.equal(ledger.get("evidence_case", currentCase).phase, "pending");
  assert(
    ledger
      .all("evidence_case")
      .some(
        ({ relatedCaseId, phase }) => relatedCaseId && phase === "conflict",
      ),
  );
});

test("native thread_spawn metadata persists parent ownership before the child turn", async (t) => {
  const ledger = await fixture(t);
  const backend = { id: "codex", type: "codex", url: "ws://127.0.0.1:1" };
  ledger.observeNativeThread(backend, {
    id: "child",
    source: {
      subAgent: { thread_spawn: { parent_thread_id: "parent", depth: 1 } },
    },
  });
  observeNativeWork({
    ledger,
    backend,
    threadId: "child",
    turn: { id: "turn", status: "completed" },
  });
  const task = ledger.tasks("subagents")[0];
  assert.equal(task.nativeParent.threadId, "parent");
  assert.equal(ledger.get("binding", task.owner).threadId, "parent");
});
