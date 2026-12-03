import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  factPhases,
  legacyShadowPhases,
  shadowProjectionPhases,
  targetFactPhases,
} from "../src/exchange/phases.mjs";
import { openExchangeShadow } from "../src/exchange/store.mjs";
import {
  importConversationLedger,
  importDelegationLedger,
} from "../src/exchange/import-legacy.mjs";
import { openConversationStore } from "../../tests/helpers/legacy-conversation-store.mjs";

const expected = {
  interaction: [
    "none",
    "waiting_peer",
    "waiting_input",
    "waiting_approval",
    "decision_persisted",
    "response_submitting",
    "resolved",
    "cancelled",
  ],
  evidence_case: ["pending", "partial", "verified", "refuted", "conflict"],
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "exchange-model-"));
  const store = await openExchangeShadow(join(root, "shadow.sqlite"));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, store };
}

test("target states, active projection subset and legacy vocabulary are explicit", () => {
  for (const [kind, phases] of Object.entries(expected)) {
    assert.deepEqual(targetFactPhases[kind], phases);
    assert.equal(new Set(factPhases[kind]).size, factPhases[kind].length);
    for (const phase of phases) assert(factPhases[kind].includes(phase));
    for (const phase of legacyShadowPhases[kind]) {
      assert(factPhases[kind].includes(phase));
      assert(!targetFactPhases[kind].includes(phase));
    }
  }
  assert.deepEqual(shadowProjectionPhases.interaction, [
    "none",
    "waiting_peer",
    "waiting_input",
    "waiting_approval",
  ]);
  assert.deepEqual(shadowProjectionPhases.evidence_case, [
    "not_required",
    "open",
  ]);
});

for (const [kind, phases] of Object.entries(expected)) {
  for (const phase of phases) {
    test(`shadow validation accepts target ${kind}.${phase} without a live writer`, async (t) => {
      const { store } = await fixture(t);
      store.put(kind, { id: "validation-fixture", phase });
      assert.equal(store.get(kind, "validation-fixture").phase, phase);
    });
  }
}

test("invalid values and phases from another dimension are rejected without modifying facts", async (t) => {
  const { store } = await fixture(t);
  for (const [kind, valid, invalid] of [
    [
      "interaction",
      "decision_persisted",
      ["unknown", "verified", "answer_sent", ""],
    ],
    [
      "evidence_case",
      "partial",
      ["unknown", "decision_persisted", "finished", ""],
    ],
  ]) {
    store.put(kind, { id: "valid-fixture", phase: valid });
    for (const phase of invalid) {
      assert.throws(
        () => store.put(kind, { id: "valid-fixture", phase }),
        /Invalid fact phase/,
      );
      assert.equal(store.get(kind, "valid-fixture").phase, valid);
    }
  }
});

test("legacy shadow values remain compatible without claiming a target conclusion", async (t) => {
  const { store } = await fixture(t);
  for (const [kind, phases] of Object.entries(legacyShadowPhases)) {
    for (const phase of phases) {
      store.put(kind, { id: phase, phase });
      assert.equal(store.get(kind, phase).phase, phase);
    }
  }
});

test("phase-1 work views match for pending and completed delegation, and exclude peer message shells", async (t) => {
  const { root, store } = await fixture(t);
  const directory = join(root, "conversation-manager");
  const legacy = await openConversationStore(directory);
  legacy.insert(
    "peer-request",
    null,
    { runtimeId: "source", threadId: "parent" },
    { runtimeId: "receiver", threadId: "peer" },
    "Fixture peer message",
    true,
  );
  legacy.close();
  const state = { tasks: {}, receipts: {}, notices: {} };
  for (const [id, status] of [
    ["pending-task", "accepted"],
    ["finished-task", "completed"],
  ]) {
    state.tasks[id] = {
      id,
      parentId: "parent",
      sourceRuntime: "source",
      scope: "research",
      status,
      ...(status === "completed" && {
        executor: { runtimeId: "receiver", threadId: "expert" },
      }),
      steps: [
        {
          id: id + "-step",
          request: id,
          ...(status === "completed" && { turnId: "completed-turn" }),
        },
      ],
    };
  }
  const path = join(root, "native.json");
  await writeFile(path, JSON.stringify(state));
  await importConversationLedger(store, join(directory, "messages.sqlite"));
  await importDelegationLedger(store, path, { format: "native_json" });
  const all = store.tasks("messages");
  const tasks = store.tasks("tasks");
  const subagents = store.tasks("subagents");
  assert.equal(all.length, 3);
  assert.equal(tasks.length, 2);
  assert.deepEqual(subagents, tasks);
  const shell = all.find(({ workVisible }) => !workVisible);
  assert(shell);
  assert(!tasks.some(({ id }) => id === shell.id));
  assert(!subagents.some(({ id }) => id === shell.id));
  assert.deepEqual(
    store
      .snapshot()
      .execution_work.map(({ phase }) => phase)
      .sort(),
    ["accepted", "completed"],
  );
  for (const kind of ["interaction", "evidence_case"])
    assert(
      store
        .snapshot()
        [kind].every(({ phase }) =>
          shadowProjectionPhases[kind].includes(phase),
        ),
    );
  assert.equal(
    JSON.parse(await readFile(path, "utf8")).tasks["pending-task"].executor,
    undefined,
  );
});
