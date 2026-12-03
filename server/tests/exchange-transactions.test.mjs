import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openExchangeLedger } from "../src/exchange/ledger.mjs";
import { createExchangeRuntimeStorage } from "../src/exchange/runtime-storage.mjs";
import {
  acceptDelegation,
  finishDelegation,
} from "../src/backends/delegation/delegation-store.mjs";
import { createInteractionRelay } from "../src/exchange/interaction-relay.mjs";
import { createResearchThreadLookup } from "../../packages/background-terminal/delegation-records.mjs";

const initial = () => ({ tasks: {}, receipts: {}, notices: {} });
const accept = (
  data,
  input = {
    request: "inspect isolated fixture",
    request_id: "first",
    scope: "research",
  },
) =>
  acceptDelegation(data, {
    parent: {
      id: "parent",
      cwd: "/fixture",
      sourceName: "Codex",
      sourceRuntime: "source",
    },
    turn: { id: "parent-turn" },
    target: "claude",
    input,
    snapshot: { model: "fixture" },
  });
async function fixture(t, beforeCommit) {
  const directory = await mkdtemp(join(tmpdir(), "exchange-transaction-"));
  const path = join(directory, "delegation", "state.json");
  await mkdir(join(directory, "delegation"));
  await writeFile(path, JSON.stringify(initial()));
  const ledgerPath = join(directory, "conversation-manager", "exchange.sqlite");
  const storage = createExchangeRuntimeStorage(path, initial(), {
    ledgerPath,
    format: "native_json",
    beforeCommit,
  });
  const store = {
    ...storage,
    async change(change) {
      let result;
      await storage.update(async (data) => {
        result = await change(data);
        return data;
      });
      return result;
    },
  };
  await storage.read();
  const ledger = await openExchangeLedger(ledgerPath);
  t.after(async () => {
    await storage.close();
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { store, storage, ledger, path, ledgerPath };
}

test("admission rollback leaves neither runtime receipt nor Task/Exchange; accepted data commits before dispatch", async (t) => {
  let inject = true;
  const f = await fixture(t, () => {
    if (inject) throw new Error("crash before admission commit");
  });
  const original = await readFile(f.path);
  await assert.rejects(
    f.store.change((data) => accept(data)),
    /crash before admission/,
  );
  assert.deepEqual((await f.store.read()).tasks, {});
  assert.equal(f.ledger.all("task").length, 0);
  inject = false;
  const response = await f.store.change((data) => accept(data));
  assert((await f.store.read()).tasks[response.task_id]);
  assert.equal(f.ledger.all("exchange").length, 1);
  assert.equal(f.ledger.all("execution_work")[0].phase, "accepted");
  assert.deepEqual(await readFile(f.path), original);
});

test("execution conclusion and outbound result commit atomically and the former JSON stays byte-for-byte unchanged", async (t) => {
  let inject = false;
  const f = await fixture(t, () => {
    if (inject) throw new Error("crash before completion commit");
  });
  const original = await readFile(f.path);
  const response = await f.store.change((data) => accept(data));
  await f.store.change((data) => {
    const task = data.tasks[response.task_id];
    task.executor = { runtimeId: "executor", threadId: "native-executor" };
    task.status = "running";
    Object.assign(task.steps[0], {
      submittedAt: Date.now(),
      turnId: "native-turn",
    });
  });
  inject = true;
  await assert.rejects(
    f.store.change((data) =>
      finishDelegation(data, data.tasks[response.task_id], "completed", {
        answer: "verified native result",
      }),
    ),
    /crash before completion/,
  );
  assert.equal(
    (await f.store.read()).tasks[response.task_id].status,
    "running",
  );
  assert.equal(f.ledger.all("execution_work")[0].phase, "running");
  assert.equal(f.ledger.all("exchange").length, 1);
  inject = false;
  await f.store.change((data) =>
    finishDelegation(data, data.tasks[response.task_id], "completed", {
      answer: "verified native result",
    }),
  );
  assert.equal(f.ledger.all("execution_work")[0].phase, "completed");
  const result = f.ledger
    .all("exchange")
    .find((exchange) => !exchange.executionWorkId);
  assert(result);
  assert.equal(f.ledger.get("delivery", result.deliveryId).phase, "pending");
  assert.equal(result.taskId, f.ledger.all("task")[0].id);
  assert.deepEqual(await readFile(f.path), original);
});

test("backend replacement during async authorization fences the entire admission commit", async (t) => {
  const f = await fixture(t);
  let connected = true;
  await assert.rejects(
    f.storage.update(
      async (data) => {
        accept(data);
        await Promise.resolve();
        connected = false;
        return data;
      },
      true,
      () => {
        if (!connected) throw new Error("source generation ended");
      },
    ),
    /generation ended/,
  );
  assert.deepEqual((await f.storage.read()).tasks, {});
  assert.equal(f.ledger.all("exchange").length, 0);
});

test("historical steps without an execution conclusion migrate as closed_unresolved while the current step remains independently accepted", async (t) => {
  const f = await fixture(t);
  const first = await f.store.change((data) => accept(data));
  await f.store.change((data) => {
    const task = data.tasks[first.task_id];
    task.status = "completed";
    task.steps[0].result = { answer: "historical answer without conclusion" };
    accept(data, {
      request: "new independent step",
      request_id: "followup",
      task_id: task.id,
      scope: "research",
    });
  });
  assert.deepEqual(
    f.ledger.all("execution_work").map(({ phase }) => phase),
    ["closed_unresolved", "accepted"],
  );
  assert.equal((await f.store.read()).tasks[first.task_id].status, "accepted");
  assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")).tasks, {});
});

test("research guards read the current SQLite document while legacy JSON remains unchanged", async (t) => {
  const f = await fixture(t);
  const response = await f.store.change((data) => accept(data));
  await f.store.change((data) => {
    const task = data.tasks[response.task_id];
    task.target = "codex";
    task.executor = { runtimeId: "runtime-one", threadId: "executor-one" };
  });
  const lookup = createResearchThreadLookup({
    paths: [f.path],
    runtimeId: "runtime-one",
    ledgerPath: f.ledgerPath,
  });
  assert.equal(await lookup("executor-one"), true);
  assert.equal(await lookup("executor-two"), false);
  await f.store.change((data) => {
    data.tasks[response.task_id].executor.threadId = "executor-two";
  });
  assert.equal(await lookup("executor-one"), false);
  assert.equal(await lookup("executor-two"), true);
  assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")).tasks, {});
});

test("a stale runtime writer cannot overwrite a replacement request committed by a new owner", async (t) => {
  const f = await fixture(t);
  const response = await f.store.change((data) => accept(data));
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const stale = f.store.change(async (data) => {
    started.resolve();
    await gate.promise;
    data.tasks[response.task_id].status = "running";
  });
  await started.promise;
  const replacement = createExchangeRuntimeStorage(f.path, initial(), {
    ledgerPath: f.ledgerPath,
    format: "native_json",
  });
  await replacement.update((data) => {
    accept(data, {
      request: "replacement requirement",
      request_id: "replacement",
      task_id: response.task_id,
      scope: "research",
    });
    return data;
  });
  gate.resolve();
  await assert.rejects(stale, /revision changed/);
  assert.equal(
    (await replacement.read()).tasks[response.task_id].steps.at(-1).request,
    "replacement requirement",
  );
  assert.equal(f.ledger.all("execution_work").length, 2);
  await replacement.close();
});

test("approval decision and response attempt are durable before native submission; lost response resolves from native history without changing the decision", async (t) => {
  const f = await fixture(t);
  const response = await f.store.change((data) => accept(data));
  const native = {
    id: "native-question",
    method: "item/commandExecution/requestApproval",
    params: { threadId: "native-executor", turnId: "native-turn" },
  };
  await f.store.change((data) => {
    const task = data.tasks[response.task_id];
    task.executor = { runtimeId: "executor", threadId: "native-executor" };
    task.status = "waiting";
    Object.assign(task.steps[0], {
      submittedAt: Date.now(),
      turnId: "native-turn",
    });
    task.request = {
      localId: "approval",
      native,
      runtimeId: "executor",
      connectionKey: "connection-1",
    };
  });
  let questions = [native];
  let submissions = 0;
  const entry = {
    connectionKey: "connection-1",
    adapter: { state: () => ({ params: { questions } }) },
  };
  const relay = createInteractionRelay({
    store: f.store,
    executor: {
      resolve: async () => entry,
      async respond() {
        const interaction = f.ledger
          .all("interaction")
          .find((record) => record.requestId === "approval");
        assert.equal(interaction.phase, "response_submitting");
        assert.deepEqual(interaction.decision.result, { decision: "accept" });
        assert.equal(interaction.attempts.length, 1);
        submissions++;
        questions = [];
        throw new Error("native response lost after submission");
      },
      call: async () => ({
        thread: { turns: [{ id: "native-turn", status: "completed" }] },
      }),
    },
    resolved: () => {},
    wake: () => {},
  });
  await assert.rejects(
    relay.respond({ id: "approval", result: { decision: "accept" } }),
    /response lost/,
  );
  await assert.rejects(
    relay.respond({ id: "approval", result: { decision: "decline" } }),
    /不同的决定/,
  );
  await relay.recover((await f.store.read()).tasks[response.task_id]);
  const interaction = f.ledger
    .all("interaction")
    .find((record) => record.requestId === "approval");
  assert.equal(interaction.phase, "resolved");
  assert.deepEqual(interaction.decision.result, { decision: "accept" });
  assert.equal(submissions, 1);
  assert.equal(
    f.ledger
      .all("evidence_case")
      .find(({ interactionId }) => interactionId === interaction.id).phase,
    "verified",
  );
});

test("reconnected pending native request reuses the persisted decision and fences cancelled interactions from late transport", async (t) => {
  const f = await fixture(t);
  const response = await f.store.change((data) => accept(data));
  const native = {
    id: "question",
    method: "item/tool/requestUserInput",
    params: { threadId: "executor", turnId: "turn" },
  };
  await f.store.change((data) => {
    const task = data.tasks[response.task_id];
    task.executor = { runtimeId: "executor-runtime", threadId: "executor" };
    task.status = "waiting";
    Object.assign(task.steps[0], { turnId: "turn", submittedAt: Date.now() });
    task.request = {
      localId: "input",
      native,
      runtimeId: "executor-runtime",
      connectionKey: "first",
    };
  });
  let generation = "first",
    lost = true,
    submissions = 0;
  const entry = {
    get connectionKey() {
      return generation;
    },
    adapter: { state: () => ({ params: { questions: [native] } }) },
  };
  const relay = createInteractionRelay({
    store: f.store,
    executor: {
      resolve: async () => entry,
      async respond() {
        submissions++;
        if (lost) throw new Error("lost before native consumed");
      },
      call: async () => ({ thread: { turns: [] } }),
    },
    resolved() {},
    wake() {},
  });
  await assert.rejects(
    relay.respond({
      id: "input",
      result: { answers: { question: "saved answer" } },
    }),
    /lost/,
  );
  await relay.recover((await f.store.read()).tasks[response.task_id]);
  assert.equal(submissions, 1);
  generation = "second";
  lost = false;
  await relay.recover((await f.store.read()).tasks[response.task_id]);
  assert.equal(submissions, 2);
  const saved = (await f.store.read()).tasks[response.task_id];
  assert.equal(saved.decisions.input.attempts.length, 2);
  assert.deepEqual(saved.decisions.input.result, {
    answers: { question: "saved answer" },
  });
  await relay.onCompletion(saved, { id: "turn", status: "interrupted" });
  const closed = f.ledger
    .all("interaction")
    .find(({ requestId }) => requestId === "input");
  assert.equal(closed.phase, "cancelled");
  await relay.onCompletion((await f.store.read()).tasks[response.task_id], {
    id: "turn",
    status: "completed",
  });
  assert.deepEqual(f.ledger.get("interaction", closed.id), closed);
});
