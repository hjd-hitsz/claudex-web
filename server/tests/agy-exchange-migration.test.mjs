import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { acceptDelegation } from "../src/backends/delegation/delegation-store.mjs";
import { openExchangeLedger } from "../src/exchange/ledger.mjs";

test("agy migrates historical results without status, preserves JSON and reopens its SQLite document", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-exchange-migration-"));
  const path = join(root, "state.json");
  const ledgerPath = join(root, "exchange.sqlite");
  const data = { sessions: {}, tasks: {}, receipts: {}, notices: {} };
  const parent = { id: "fixture-parent", cwd: root, turns: [] };
  data.sessions[parent.id] = parent;
  const accept = (input) =>
    acceptDelegation(data, {
      parent,
      turn: { id: "fixture-turn" },
      target: "codex",
      input,
      snapshot: { model: "fixture" },
    });
  const response = accept({
    request: "first step",
    request_id: "first",
    scope: "research",
  });
  const task = data.tasks[response.task_id];
  task.status = "completed";
  task.steps[0].result = { answer: "old result without an execution status" };
  accept({
    request: "follow-up",
    request_id: "follow-up",
    task_id: task.id,
    scope: "research",
  });
  task.status = "completed";
  task.steps[1].result = { status: "completed", answer: "final result" };
  const original = JSON.stringify(data);
  await writeFile(path, original, { mode: 0o600 });
  let store = createAgyStore(root, { ledgerPath, runtimeId: "agy-fixture" });
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const persisted = JSON.parse(original);
  assert.deepEqual(await store.read(), persisted);
  await store.change((current) => {
    current.sessions[parent.id].name = "Recovered";
  });
  await store.close();
  store = createAgyStore(root, { ledgerPath, runtimeId: "agy-fixture" });
  const restored = await store.read();
  assert.equal(restored.sessions[parent.id].name, "Recovered");
  assert.deepEqual(restored.tasks, persisted.tasks);
  assert.equal(await readFile(path, "utf8"), original);
  const ledger = await openExchangeLedger(ledgerPath);
  try {
    assert.deepEqual(
      ledger.all("execution_work").map(({ phase }) => phase),
      ["closed_unresolved", "completed"],
    );
  } finally {
    ledger.close();
  }
});
