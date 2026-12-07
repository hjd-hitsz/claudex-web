import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function displayedSeconds(text) {
  const units = { 天: 86400, 小时: 3600, 分: 60, 秒: 1 };
  return [...text.matchAll(/(\d+)(天|小时|分|秒)/g)].reduce(
    (sum, [, value, unit]) => sum + Number(value) * units[unit],
    0,
  );
}

// The task stays running in its native runtime. Real checkpoints use the system
// clock; the hour checkpoint changes browser Date only and is labeled separately.
export async function captureBackgroundTime({
  page,
  task,
  backend,
  output,
  evidence,
  checkRunning,
}) {
  assert.ok(task.startedAt > Date.UTC(2000, 0, 1));
  const row = page
    .locator(".background-task-row")
    .filter({ has: page.getByText(task.title, { exact: true }) });
  const time = row.locator(".background-task-times");
  async function refresh() {
    await page
      .getByRole("button", { name: "刷新后台任务", exact: true })
      .click();
  }
  for (const seconds of [5, 65]) {
    const remaining = task.startedAt + seconds * 1000 + 60 - Date.now();
    if (remaining > 0) await delay(remaining);
    assert.equal(await checkRunning(), true, "真实任务在截图时仍运行");
    await refresh();
    await page.waitForFunction(
      ({ title, seconds }) => {
        const row = [...document.querySelectorAll(".background-task-row")].find(
          (r) => r.querySelector("strong")?.textContent === title,
        );
        const text =
          row?.querySelector(".background-task-times")?.textContent || "";
        const total = [...text.matchAll(/(\d+)(小时|分|秒)/g)].reduce(
          (n, [, v, u]) => n + Number(v) * { 小时: 3600, 分: 60, 秒: 1 }[u],
          0,
        );
        return total >= seconds && total <= seconds + 2;
      },
      { title: task.title, seconds },
    );
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      const before = Date.now();
      const text = await time.innerText();
      const after = Date.now();
      const actual = displayedSeconds(text);
      assert.ok(
        actual >= Math.floor((before - task.startedAt) / 1000) - 1 &&
          actual <= Math.floor((after - task.startedAt) / 1000),
        JSON.stringify({ text, before, after, task }),
      );
      const screenshot = `${backend}-real-${seconds}s-${theme}.png`;
      await page.screenshot({
        path: join(output, screenshot),
        animations: "disabled",
      });
      (evidence.timings ||= []).push({
        backend,
        kind: "real-runtime, system clock",
        targetSeconds: seconds,
        startedAt: task.startedAt,
        observedBefore: before,
        observedAfter: after,
        text,
        displayedSeconds: actual,
        screenshot,
      });
    }
  }
  await page.clock.setFixedTime(task.startedAt + 3661000);
  await refresh();
  await page.getByText("已运行 1小时1分1秒", { exact: true }).waitFor();
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme });
    const screenshot = `${backend}-simulated-3661s-${theme}.png`;
    await page.screenshot({
      path: join(output, screenshot),
      animations: "disabled",
    });
    evidence.timings.push({
      backend,
      kind: "controlled browser clock; native task remains real",
      startedAt: task.startedAt,
      browserNow: task.startedAt + 3661000,
      text: await time.innerText(),
      screenshot,
    });
  }
  await page.clock.setSystemTime(Date.now());
  await page.emulateMedia({ colorScheme: "light" });
  await refresh();
}
