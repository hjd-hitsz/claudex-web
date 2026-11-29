import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";

export async function testAgyCapabilityFailures({ page, context, output }) {
  const evidence = [];
  const screenshot = (name) =>
    page.screenshot({ path: new URL(name + ".png", output).pathname });
  const summary = page.locator(".process-history > summary");
  const tool = page
    .locator(".activity .activity-summary")
    .filter({ hasText: "read_file" });
  const busy = page.getByText("原生会话数据库忙（SQLITE_BUSY），请稍后重试", {
    exact: true,
  });
  const detail = page.getByRole("button", {
    name: "展开对话详情",
    exact: true,
  });
  const background = page.getByRole("region", {
    name: "后台终端",
    exact: true,
  });
  const compaction = page.locator(".compaction-status.unconfirmed");
  const publishCompaction = () =>
    page.evaluate(() =>
      window.backendSocket.emit({
        method: "lan/compaction",
        params: {
          threadId: "backend:agy:secretary",
          compaction: {
            id: "isolated-compaction",
            status: "unconfirmed",
            source: "automatic",
            error: "原生会话数据库忙（SQLITE_BUSY），请稍后重试",
          },
        },
      }),
    );

  await summary.first().click();
  await tool.click();
  await busy.waitFor();
  await screenshot("tool-result-busy");
  await publishCompaction();
  await compaction.getByText(/无法确认整理结果.*SQLITE_BUSY/).waitFor();
  await screenshot("compaction-unconfirmed");
  if (await detail.isVisible()) await detail.click();
  await background
    .getByRole("alert")
    .getByText(/无法读取.*后台终端/)
    .waitFor();
  await screenshot("background-failed");
  const hideDetail = page.getByRole("button", {
    name: "折叠对话详情",
    exact: true,
  });
  if (await hideDetail.isVisible()) await hideDetail.click();

  const input = page.getByRole("textbox", { name: "消息", exact: true });
  const draft = "核对推理档位，保留这段隔离草稿。";
  await input.fill(draft);
  await input.press("Control+Enter");
  await page
    .getByText(/未应用推理档位「high」/)
    .first()
    .waitFor();
  assert.equal(await input.innerText(), draft);
  await screenshot("effort-error-draft");

  await page.locator(".assistant-message").hover();
  await page.getByRole("button", { name: "从这里继续", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("alert")
    .getByText(/分支已创建，标题同步失败/)
    .waitFor();
  await screenshot("fork-title-failed");
  await page.evaluate(() => {
    window.fixtureAllowRename = true;
  });
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    await page.evaluate(() =>
      window.fixtureRequests
        .filter(({ method }) =>
          ["thread/fork", "thread/name/set"].includes(method),
        )
        .map(({ method, params }) => [method, params.threadId]),
    ),
    [
      ["thread/fork", "backend:agy:secretary"],
      ["thread/name/set", "backend:agy:branch"],
      ["thread/name/set", "backend:agy:branch"],
    ],
  );

  const zoomPage = await context.newPage();
  await zoomPage.goto("chrome://settings/appearance");
  const zoom = zoomPage.locator("#zoomLevel");
  for (const theme of ["light", "dark"])
    for (const width of [1440, 420]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 980 });
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await zoom.selectOption(String(scale));
        await page.reload();
        await summary.first().waitFor();
        await publishCompaction();
        await compaction.waitFor();
        const metrics = await page.evaluate(() => ({
          dpr: devicePixelRatio,
          viewport: innerWidth,
          scroll: document.documentElement.scrollWidth,
          compactionRight: document
            .querySelector(".compaction-status")
            .getBoundingClientRect().right,
          workspaceToolsLeft: document
            .querySelector(".context-tools")
            .getBoundingClientRect().left,
        }));
        assert.ok(
          Math.abs(metrics.dpr - scale) < 0.02,
          JSON.stringify(metrics),
        );
        assert.ok(
          metrics.scroll <= metrics.viewport + 1,
          JSON.stringify(metrics),
        );
        if (width === 420) {
          if (metrics.viewport <= 480)
            assert.ok(
              metrics.compactionRight <= metrics.workspaceToolsLeft,
              JSON.stringify(metrics),
            );
          await page
            .getByRole("button", { name: "显示侧栏", exact: true })
            .click();
          await page.waitForFunction(
            () =>
              Math.abs(
                document.querySelector(".sidebar").getBoundingClientRect().left,
              ) < 1,
          );
          if (scale === 1) await screenshot(`sidebar-${theme}-${width}`);
          await page
            .getByRole("button", { name: "收起侧栏", exact: true })
            .click();
          await page.waitForFunction(
            () =>
              !document.activeElement?.closest(".sidebar") &&
              document.querySelector(".sidebar").getBoundingClientRect()
                .right <= 1,
          );
        }
        if ([1, 2].includes(scale))
          await screenshot(`states-${theme}-${width}-${scale}`);
        evidence.push({ theme, width, scale, ...metrics });
      }
    }
  await zoom.selectOption("1");
  await zoomPage.close();
  await writeFile(
    new URL("layout.json", output),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(
    "PASS Antigravity 工具、整理、后台终端、推理档位及分支标题失败状态",
  );
  console.log(
    `PASS 深浅主题、桌面与窄屏的 ${evidence.length} 组实际缩放和侧栏焦点`,
  );
}
