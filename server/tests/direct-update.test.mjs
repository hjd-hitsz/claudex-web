import assert from "node:assert/strict";
import test from "node:test";
import { createRequestDrain } from "../src/updates/request-drain.mjs";
import { protectedWork } from "../src/updates/protected-work.mjs";
import { deploymentStatus } from "../src/updates/status.mjs";

test("handoff drains admitted requests without considering native model turns", async () => {
  const requests = createRequestDrain("fixture", 50);
  const done = requests.enter();
  let drained = false;
  const pending = requests.wait().then(() => {
    drained = true;
  });
  await Promise.resolve();
  assert.equal(drained, false);
  done();
  await pending;
  assert.equal(drained, true);
});
test("unacknowledged requests have a bounded failure and keep their owner", async () => {
  const requests = createRequestDrain("fixture", 10);
  const done = requests.enter();
  await assert.rejects(requests.wait(), /原执行进程继续持有请求/);
  assert.equal(requests.size, 1);
  done();
  await requests.wait();
});
test("dead or unverified background metadata cannot hold an update lock", () => {
  assert.equal(
    protectedWork(
      {
        backgroundTasks: {
          dead: { status: "unknown", pid: 999 },
          ended: { status: "completed", pid: 123 },
          missing: "unknown",
        },
      },
      () => false,
    ),
    false,
  );
  assert.equal(
    protectedWork(
      { backgroundTasks: { live: { status: "unknown", pid: 123 } } },
      () => true,
    ),
    true,
  );
  assert.equal(
    protectedWork({ activeTurns: { current: "native-turn" } }),
    true,
  );
});
test("protected compatible native owner completes control deployment; business failure is terminal", () => {
  const base = {
    generation: 2,
    phase: "synced",
    required: ["agy"],
    components: {
      agy: {
        generation: 2,
        phase: "protected",
        protectedNativeExecution: true,
      },
    },
  };
  assert.equal(
    deploymentStatus(base, { generation: 2, phase: "synced" }).phase,
    "synced",
  );
  assert.equal(
    deploymentStatus(base, {
      generation: 2,
      phase: "failed",
      error: "model/list failed",
    }).phase,
    "failed",
  );
});

test("a previous generation business failure never becomes a new generation failure", () => {
  const workers = {
    generation: 3,
    phase: "updating",
    required: ["agy"],
    components: { agy: { generation: 2, phase: "failed" } },
  };
  assert.equal(
    deploymentStatus(workers, { generation: 2, phase: "failed" }).phase,
    "updating",
  );
});
