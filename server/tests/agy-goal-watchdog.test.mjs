import assert from "node:assert/strict";
import test from "node:test";
import { createGoalWatchdog } from "../src/backends/agy/goal-watchdog.mjs";

for (const lastEvent of ["PreInvocation", "PostInvocation", "PreToolUse"])
  test(`watchdog 核对模型和工具进展，末次 ${lastEvent} 仍检测缺失回执`, async () => {
    let clock = 0;
    const blocked = [];
    const run = { bindings: { root: { start: 0 } } };
    const receipt = {
      seen: true,
      lastEvent,
      firstDue: 10,
      events: { root: { PreInvocation: 1, PostInvocation: 1, PreToolUse: 1 } },
    };
    const s = {
      id: "web",
      goal: { status: "active", execution: { runId: "run" } },
      goalRuns: { run },
    };
    const check = createGoalWatchdog({
      store: { read: async () => ({ sessions: { web: s } }) },
      sessions: () => ({
        active: new Map([["web", { goalRunId: "run" }]]),
        native: {},
      }),
      receipts: new Map([["run", receipt]]),
      accounting: {
        read: () => ({
          status: "ready",
          cursor: 2,
          calls: [1, 2].map((step) => ({
            step,
            source: "transcript",
            tools: ["run_command"],
          })),
        }),
      },
      flush: async () => s,
      block: async (...p) => blocked.push(p),
      now: () => clock / 1000,
      clock: () => clock,
      hookDeadlineMs: 10,
    });
    await check();
    assert.equal(blocked.length, 0);
    clock = 11;
    await check();
    assert.equal(blocked[0][1], "hookUnavailable");
    console.log(
      `WATCHDOG ${lastEvent}: gapAt=0 cancelledAt=11 deadline=10 (controlled milliseconds)`,
    );
  });
