import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";
import { createGoalWatchdog } from "../src/backends/agy/goal-watchdog.mjs";
import { createGoalAdmission } from "../src/backends/agy/goal-admission.mjs";
import {
  goalTranscript,
  goalReadMetrics,
} from "../src/backends/agy/goal-transcript.mjs";

test("20个暂停/完成目标、每个100个历史run，10次tick无证据扫描与Exchange写入", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-goal-efficiency-"));
  let writes = 0,
    scans = 0;
  const store = createAgyStore(root, {
    ledgerPath: join(root, "exchange.sqlite"),
    runtimeId: "agy:test",
    backend: { type: "agy", id: "agy" },
    beforeCommit() {
      writes++;
    },
  });
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.change((d) => {
    for (let i = 0; i < 20; i++)
      d.sessions[i] = {
        id: String(i),
        turns: [],
        goal: {
          id: String(i),
          status: i % 2 ? "paused" : "complete",
          execution: {},
        },
        goalRuns: Object.fromEntries(
          Array.from({ length: 100 }, (_, r) => [
            r,
            {
              goalId: "old-" + r,
              submittedAt: 1,
              settledAt: 2,
              bindings: { native: { start: r, end: r + 1 } },
            },
          ]),
        ),
      };
  });
  let storeReads = 0;
  const read = store.read;
  store.read = (...args) => {
    storeReads++;
    return read(...args);
  };
  const watchdog = createGoalWatchdog({
    store,
    sessions: () => ({ active: new Map(), native: { busy: () => false } }),
  });
  const admission = createGoalAdmission({
    store,
    sessions: () => ({
      busy: () => false,
      native: {
        refresh: async () => {
          scans++;
        },
      },
    }),
    goals: {
      get: async () => {
        scans++;
      },
    },
    flush: async () => {
      scans++;
    },
  });
  t.after(admission.close);
  const before = writes;
  const visits = { ...store.goalMetrics };
  for (let i = 0; i < 10; i++) {
    await watchdog();
    await admission.tick();
  }
  const sessionVisits = store.goalMetrics.sessionVisits - visits.sessionVisits;
  const runVisits = store.goalMetrics.runVisits - visits.runVisits;
  assert.equal(storeReads, 0);
  assert.equal(sessionVisits, 0);
  assert.equal(runVisits, 0);
  assert.equal(scans, 0);
  assert.equal(writes - before, 0);
  await store.change(() => {});
  assert.equal(
    writes - before,
    0,
    "no-op runtime document transaction is skipped",
  );
  console.log(
    JSON.stringify({
      scenario: "20 goals x 100 history runs x 10 ticks",
      priorAlgorithm: {
        nativeGoalScans: 200,
        runEvidenceCollections: 20000,
        minimumWrites: 400,
      },
      priorBasis:
        "source loop count; baseline excludes native refresh and accounting writes",
      reviewedBaseline: {
        storeReads: 20,
        sessionVisits: 400,
        runVisits: 20000,
      },
      measured: {
        storeReads,
        sessionVisits,
        runVisits,
        scans,
        writes: writes - before,
      },
    }),
  );
});

test("20000行transcript按文件版本复用，追加只读增量，截断与非法JSON使缓存失效", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-transcript-cursor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "transcript.jsonl");
  const rows = Array.from({ length: 20000 }, (_, step_index) => ({
    step_index,
    content: "isolated evidence ".repeat(10),
  }));
  await writeFile(path, rows.map(JSON.stringify).join("\n") + "\n");
  assert.equal(goalTranscript(path).rows.length, 20000);
  const before = { ...goalReadMetrics };
  for (let i = 0; i < 20; i++)
    assert.equal(goalTranscript(path).rows.length, 20000);
  assert.equal(goalReadMetrics.bytes, before.bytes);
  assert.equal(goalReadMetrics.scans, before.scans);
  await appendFile(
    path,
    JSON.stringify({ step_index: 20000, content: "new" }) + "\n",
  );
  assert.equal(goalTranscript(path).rows.length, 20001);
  assert.ok(goalReadMetrics.bytes - before.bytes < 256);
  console.log(
    JSON.stringify({
      transcriptRows: 20000,
      repeatedReads: 20,
      unchangedBytesRead: 0,
      appendBytesRead: goalReadMetrics.bytes - before.bytes,
    }),
  );
  await writeFile(path, '{"step_index":0}\n');
  assert.equal(goalTranscript(path).rows.length, 1);
  await writeFile(path, "{invalid-json\n");
  assert.throws(() => goalTranscript(path), SyntaxError);
});

test("冷启动仅恢复一次活动集合，状态提交只更新涉及的会话", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-goal-cold-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "state.json"),
    JSON.stringify({
      sessions: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [
          String(i),
          {
            id: String(i),
            turns: [],
            goal: {
              id: String(i),
              status: i % 2 ? "paused" : "complete",
              execution: {},
            },
            goalRuns: Object.fromEntries(
              Array.from({ length: 100 }, (_, n) => [
                String(n),
                { submittedAt: 1, settledAt: 2 },
              ]),
            ),
          },
        ]),
      ),
    }),
  );
  const store = createAgyStore(root);
  let storeReads = 0;
  const read = store.read;
  store.read = () => {
    storeReads++;
    return read();
  };
  const sessions = () => ({
    active: new Map(),
    busy: () => false,
    native: { busy: () => false },
  });
  const watchdog = createGoalWatchdog({ store, sessions });
  const admission = createGoalAdmission({ store, sessions });
  t.after(admission.close);
  for (let i = 0; i < 10; i++) {
    await watchdog();
    await admission.tick();
  }
  assert.equal(storeReads, 1);
  assert.deepEqual(store.goalMetrics, { sessionVisits: 20, runVisits: 2000 });
  console.log(
    JSON.stringify({
      scenario: "cold 20 x 100 x 10",
      baseline: { storeReads: 20, sessionVisits: 400, runVisits: 20000 },
      measured: { storeReads, ...store.goalMetrics },
    }),
  );
  const visits = { ...store.goalMetrics };
  await store.change((data) => {
    data.sessions["0"].goal.status = "active";
  });
  assert.equal(store.goalMetrics.sessionVisits - visits.sessionVisits, 1);
  assert.equal(store.goalMetrics.runVisits - visits.runVisits, 0);
  assert.deepEqual(
    (await store.goalSessions()).map((s) => s.id),
    ["0"],
  );
  await store.change((data) => {
    data.sessions["0"].goal.status = "paused";
  });
  assert.deepEqual(await store.goalSessions(), []);
  await store.change((data) => {
    data.sessions["0"].goalRuns.live = { submittedAt: 3 };
  });
  assert.equal((await store.goalSessions()).length, 1);
  await store.change((data) => {
    data.sessions["0"].goalRuns.live.settledAt = 4;
  });
  assert.deepEqual(await store.goalSessions(), []);
  await store.change((data) => {
    data.sessions["0"].goalBackgroundTasks = {
      task: { goalId: "0", status: "running" },
    };
  });
  assert.equal((await store.goalSessions()).length, 1);
  await store.change((data) => {
    data.sessions["0"].goalBackgroundTasks.task.status = "completed";
  });
  assert.deepEqual(await store.goalSessions(), []);
});
