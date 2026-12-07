import test from "node:test";
import assert from "node:assert/strict";
import {
  backgroundElapsedMs,
  formatBackgroundElapsed,
  backgroundExitCode,
} from "../src/domain/background-task-timing.js";

const now = Date.UTC(2026, 11, 7, 10);
test("后台任务从毫秒启动时间计算，秒、分、小时、天边界保持中文格式", () => {
  for (const [seconds, text] of [
    [0, "0秒"],
    [5, "5秒"],
    [59, "59秒"],
    [60, "1分0秒"],
    [65, "1分5秒"],
    [3599, "59分59秒"],
    [3600, "1小时0分0秒"],
    [3661, "1小时1分1秒"],
    [86399, "23小时59分59秒"],
    [86400, "1天0秒"],
    [90061, "1天1小时1分1秒"],
  ]) {
    const elapsed = backgroundElapsedMs(
      { status: "running", startedAt: now - seconds * 1000 },
      now,
    );
    assert.equal(elapsed, seconds * 1000);
    assert.equal(formatBackgroundElapsed(elapsed), text);
  }
});
test("缺失、零、秒单位、微秒、字符串、未来和顺序错误的时间保持空值", () => {
  for (const startedAt of [
    undefined,
    null,
    0,
    NaN,
    Infinity,
    now / 1000,
    now * 1000,
    String(now),
    now + 1,
  ])
    assert.equal(
      backgroundElapsedMs({ status: "running", startedAt }, now),
      null,
    );
  for (const completedAt of [undefined, 0, now / 1000, now - 10000, now + 1])
    assert.equal(
      backgroundElapsedMs(
        { status: "completed", startedAt: now - 5000, completedAt },
        now,
      ),
      null,
    );
  for (const status of ["unknown", "orphaned", "interrupted"])
    assert.equal(
      backgroundElapsedMs(
        { status, startedAt: Date.UTC(2023, 0, 1), completedAt: now },
        now,
      ),
      null,
    );
});
test("历史终态用实际结束时间冻结，合法长任务按天显示；活动任务忽略旧结束字段", () => {
  const task = {
    status: "completed",
    startedAt: Date.UTC(2023, 0, 1),
    completedAt: Date.UTC(2023, 0, 1) + 65000,
  };
  assert.equal(backgroundElapsedMs(task, now), 65000);
  assert.equal(
    backgroundElapsedMs(
      { ...task, status: "running", startedAt: now - 5000 },
      now,
    ),
    5000,
  );
  assert.equal(
    formatBackgroundElapsed(
      backgroundElapsedMs(
        { status: "running", startedAt: now - 86400000 * 3 },
        now,
      ),
    ),
    "3天0秒",
  );
});
test("退出码按整数原值显示，零保留，空值及非数值保持缺失", () => {
  for (const value of [0, 1, 137, -1])
    assert.equal(backgroundExitCode(value), value);
  for (const value of [null, undefined, "0", NaN, Infinity, 1.5])
    assert.equal(backgroundExitCode(value), null);
});
