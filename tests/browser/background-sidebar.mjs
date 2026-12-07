import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStaticHandler } from "../../server/src/http/static.mjs";
import { backendFixture } from "../helpers/backend-browser-fixture.mjs";
import { backgroundSidebarDom } from "../helpers/background-sidebar-dom.mjs";
import { serveDemoSession } from "../helpers/browser-session.mjs";

const output = resolve(
  process.env.BACKGROUND_SIDEBAR_OUTPUT || ".cache/background-sidebar",
);
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "claudex-background-sidebar-"));
const serve = createStaticHandler(resolve("client/dist"));
const server = createServer((req, res) => {
  if (serveDemoSession(req, res)) return;
  return serve(req, res, new URL(req.url, "http://fixture").pathname);
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const origin = "http://127.0.0.1:" + server.address().port;
const longTitle = "核对源码中的终端归属、检查时间和结果回投";
const terminalTitle = "持续运行验证脚本并记录隔离工作区的输出";
const turnId = "legacy-turn";
const request = {
  id: "sidebar-test-request",
  type: "userMessage",
  turnId,
  content: [{ type: "text", text: "核对并行执行与后台终端。" }],
};
const activity = (agentThreadId, agentPath, kind = "started") => ({
  id: agentThreadId,
  type: "subAgentActivity",
  agentThreadId,
  agentPath,
  kind,
  turnId,
});
const delegation = (taskId, agentStatus) => ({
  ...activity("delegation/" + taskId, "Codex"),
  agentStatus,
  delegation: { taskId, taskSummary: longTitle, status: agentStatus },
});
const active = activity("running-review", "接口检查");
const completed = activity("completed-review", "输出核对", "completed");
const delegates = [
  delegation("12345678-accepted", "running"),
  delegation("87654321-completed", "completed"),
];
const startedAt = Date.now() - 90000;
const nextCheckAt = Date.now() + 1200000;
const task = (id, address, owner) => ({
  id,
  title: terminalTitle,
  status: "running",
  startedAt,
  nextCheckAt,
  threadId: address,
  owner,
});
const tasks = [
  task("main", "legacy"),
  task("first-check", active.id, {
    kind: "agent",
    id: active.id,
    label: active.agentPath,
  }),
  task("second-check", active.id, {
    kind: "agent",
    id: active.id,
    label: active.agentPath,
  }),
  task("same-task-id", delegates[0].agentThreadId, {
    kind: "delegation",
    id: delegates[0].delegation.taskId,
    label: longTitle,
  }),
  {
    ...task("same-task-id", delegates[1].agentThreadId, {
      kind: "delegation",
      id: delegates[1].delegation.taskId + "/nested-review",
      label: longTitle,
      agentLabel: "归档核对",
    }),
    executionThreadId: "nested-review",
  },
];
const [mainTask, agentTask, , delegatedTask] = tasks;
const fixture = (activities, terminals) => ({
  colorMode: "system",
  codexItems: [request, ...activities],
  backgroundTasks: { legacy: terminals },
});
const fixtures = {
  matrix: fixture([active, ...delegates, completed], tasks),
  delegation: fixture([delegates[0], completed], [delegatedTask]),
  "a-running": fixture([active, delegates[0]], [agentTask, delegatedTask]),
  "b-completed": fixture([{ ...active, kind: "completed" }], [agentTask]),
  "c-agent-only": fixture([active], []),
  "d-terminal-first": fixture([], [agentTask]),
  "e-main-only": fixture([], [mainTask]),
  "f-duplicates": fixture(delegates, [
    { ...delegatedTask, id: "job-00000001" },
    { ...delegatedTask, id: "job-00000002" },
    task("job-00000003", delegates[1].agentThreadId, {
      kind: "delegation",
      id: delegates[1].delegation.taskId,
      label: longTitle,
    }),
  ]),
  "g-empty": fixture([], []),
};
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH,
  headless: true,
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 2,
  args: ["--disable-gpu", "--no-proxy-server"],
});
try {
  const page = context.pages()[0];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.addInitScript({
    content: `const fixtures = ${JSON.stringify(fixtures)};
      const data = fixtures[location.search.slice(1)] ?? fixtures.matrix;
      (${backendFixture})(data);
      window.removeFixtureTerminals = () => data.backgroundTasks.legacy.splice(0);`,
  });
  const settings = await context.newPage();
  await settings.goto("chrome://settings/appearance");
  const zoom = settings.locator("#zoomLevel");
  const overview = page.getByRole("region", { name: "对话功能" });
  const agents = overview.getByRole("region", { name: "子代理", exact: true });
  const terminal = overview.getByRole("region", {
    name: "后台终端",
    exact: true,
  });
  const agent = agents.locator(".context-agent-row").filter({
    has: page.getByText(active.agentPath, { exact: true }),
  });
  const agentTerminals = terminal.getByRole("group", {
    name: "子代理 接口检查",
    exact: true,
  });
  const nested = terminal.getByRole("group", {
    name: "子代理 归档核对",
    exact: true,
  });
  const counter = page.getByRole("button", { name: /^后台终端，/ });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const capture = (locator, name) =>
    locator.screenshot({
      path: join(output, name + ".png"),
      animations: "disabled",
    });
  const assertStaticHeadings = (headings) =>
    assert.ok(
      headings.every(
        ({ detailsButton, interactiveControls }) =>
          detailsButton === null && interactiveControls === 0,
      ),
      JSON.stringify(headings),
    );
  const snapshots = [];
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      for (const scale of [0.8, 1, 1.25, 1.5, 2]) {
        await zoom.selectOption(String(scale));
        await page.goto(origin);
        await counter.click();
        await terminal.locator(".background-task-row").nth(4).waitFor();
        assert.doesNotMatch(
          await terminal.innerText(),
          /个运行中|项目托管|原生任务/,
        );
        await agent.getByText("运行中", { exact: true }).waitFor();
        assert.equal(
          await agentTerminals.locator(".background-task-row").count(),
          2,
        );
        assert.equal(await nested.locator(".background-task-row").count(), 1);
        assert.equal(
          await terminal
            .getByRole("group", { name: "主会话", exact: true })
            .locator(".background-task-row")
            .count(),
          1,
        );
        const snapshot = await backgroundSidebarDom(page);
        assert.ok(Math.abs(snapshot.viewport.width - width / scale) <= 1);
        assert.ok(Math.abs(snapshot.viewport.dpr - 2 * scale) < 0.02);
        assert.equal(snapshot.composerCounter, "后台终端，5 个运行中");
        assert.equal(snapshot.rows.length, 5);
        assert.equal(snapshot.siblingSections, true);
        assert.equal(snapshot.terminalsInAgentSection, 0);
        assert.equal(snapshot.agentsInTerminalSection, 0);
        assert.equal(snapshot.headings.length, 5);
        assertStaticHeadings(snapshot.headings);
        assert.equal(snapshot.agentRows.length, 4);
        const groupTitles = snapshot.headings.filter(({ name }) => name);
        const sameTerminalOwners = groupTitles.filter(
          ({ name }) => name === longTitle,
        );
        assert.deepEqual(
          sameTerminalOwners.map(({ identifier }) => identifier),
          ["12345678", "87654321"],
        );
        assert.ok(
          sameTerminalOwners.every(
            ({ detailsButton }) => detailsButton === null,
          ),
        );
        const sameTitle = snapshot.agentRows.filter(
          ({ name }) => name === longTitle,
        );
        assert.deepEqual(
          sameTitle.map(({ identifier, status }) => [identifier, status]),
          [
            ["12345678", "running"],
            ["87654321", "completed"],
          ],
        );
        assert.equal(
          snapshot.agentRows.find(({ name }) => name === completed.agentPath)
            ?.status,
          "completed",
        );
        assert.ok(
          sameTitle.some(({ horizontalOverflow }) => horizontalOverflow > 0),
        );
        for (const title of [
          ...groupTitles,
          ...snapshot.agentRows,
          ...snapshot.rows,
        ]) {
          assert.equal(title.lines, 1, JSON.stringify(title));
          assert.ok(!title.scrollable && title.ellipsis && title.noWrap);
          assert.ok(title.tooltip);
        }
        for (const row of snapshot.rows) {
          assert.equal(row.section, "后台终端");
          assert.match(row.times, /已运行 \d+ 秒/);
          assert.match(row.times, /下次检查 /);
          assert.ok(Math.abs(row.iconOffset) <= 1);
          assert.ok(Math.abs(row.stopOffset) <= 2);
          assert.ok(!row.overlapsStop, JSON.stringify({ width, scale, row }));
        }
        snapshots.push({ width, scale, colorScheme, ...snapshot });
        if (scale === 1) {
          await capture(overview, width + "-" + colorScheme + "-overview");
          await capture(
            agentTerminals,
            width + "-" + colorScheme + "-agent-terminals",
          );
        }
      }
    }
  }
  await zoom.selectOption("1");
  await page.goto(origin);
  await counter.click();
  await agent.getByText("运行中", { exact: true }).waitFor();
  await page.evaluate(
    ({ activity, turnId }) =>
      window.backendSocket.emit("item/completed", {
        threadId: "legacy",
        turnId,
        item: { ...activity, kind: "completed" },
      }),
    { activity: active, turnId },
  );
  await agent.getByText("已完成", { exact: true }).waitFor();
  await agentTerminals.locator(".background-task-row").first().waitFor();
  await page.evaluate(() => window.removeFixtureTerminals());
  await terminal.waitFor({ state: "detached" });
  assert.equal(
    await overview
      .locator(
        ".background-task-placeholder,.background-task-counts,.background-task-history-count",
      )
      .count(),
    0,
  );
  await counter.waitFor({ state: "detached" });
  await agent.getByText("已完成", { exact: true }).waitFor();
  await capture(overview, "completed-after-terminal-exit");
  snapshots.push({
    case: "terminal-exit",
    ...(await backgroundSidebarDom(page)),
  });

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.goto(origin + "/?delegation");
      await counter.click();
      const group = terminal.getByRole("group", {
        name: "委派会话 " + longTitle,
        exact: true,
      });
      await group.getByRole("button", { name: /^停止 / }).waitFor();
      assert.equal(
        await group
          .locator(":scope > .background-task-group-heading button")
          .count(),
        0,
      );
      await agents.getByRole("button", { name: /Codex 运行中$/ }).waitFor();
      await agents.getByRole("button", { name: /输出核对 已完成$/ }).waitFor();
      const snapshot = await backgroundSidebarDom(page);
      assert.equal(snapshot.siblingSections, true);
      assert.equal(snapshot.terminalsInAgentSection, 0);
      assert.equal(snapshot.agentsInTerminalSection, 0);
      assert.equal(snapshot.rows.length, 1);
      assert.deepEqual(
        snapshot.agentRows.map(({ status }) => status),
        ["running", "completed"],
      );
      await capture(overview, `delegation-${width}-${colorScheme}`);
      snapshots.push({ case: "delegation", width, colorScheme, ...snapshot });
    }
  }

  const agentScope = "子代理 接口检查";
  const delegationScope = "委派会话 " + longTitle;
  const cases = [
    {
      name: "a-running",
      scopes: [agentScope, delegationScope],
      states: ["运行中", "运行中"],
    },
    { name: "b-completed", scopes: [agentScope], states: ["已完成"] },
    { name: "c-agent-only", scopes: [], states: ["运行中"] },
    { name: "d-terminal-first", scopes: [agentScope], states: [] },
    { name: "e-main-only", scopes: ["主会话"], states: [] },
    {
      name: "f-duplicates",
      scopes: [delegationScope, delegationScope, delegationScope],
      states: ["运行中", "执行已结束"],
    },
    { name: "g-empty", scopes: [], states: [] },
  ];
  for (const { name, scopes, states } of cases) {
    await page.goto(origin + "/?" + name);
    await page.locator(".context-tools").waitFor();
    if (await button("展开对话详情").isVisible())
      await button("展开对话详情").click();
    await overview.getByRole("navigation", { name: "工作区工具" }).waitFor();
    if (scopes.length) {
      await terminal
        .locator(".background-task-row")
        .nth(scopes.length - 1)
        .waitFor();
      await counter.waitFor();
    }
    const hasAgentsSection = Boolean(scopes.length || states.length);
    if (hasAgentsSection)
      await agents.getByText(String(states.length), { exact: true }).waitFor();
    assert.equal(await terminal.count(), Number(Boolean(scopes.length)));
    assert.equal(await agents.count(), Number(hasAgentsSection));
    assert.equal(await counter.count(), Number(Boolean(scopes.length)));
    const snapshot = await backgroundSidebarDom(page);
    assert.equal(
      snapshot.siblingSections,
      hasAgentsSection && Boolean(scopes.length),
    );
    assert.equal(snapshot.terminalsInAgentSection, 0);
    assert.equal(snapshot.agentsInTerminalSection, 0);
    assert.deepEqual(
      snapshot.agentRows.map(({ stateLabel }) => stateLabel),
      states,
    );
    assert.ok(snapshot.agentRows.every(({ detailsButton }) => detailsButton));
    assert.deepEqual(
      snapshot.rows.map(({ scope }) => scope),
      scopes,
    );
    assert.ok(
      snapshot.rows.every(
        ({ times, stop }) =>
          /已运行 .*下次检查/s.test(times) && stop.startsWith("停止 "),
      ),
    );
    assertStaticHeadings(snapshot.headings);
    if (name === "f-duplicates") {
      assert.deepEqual(
        snapshot.headings.map(({ identifier }) => identifier),
        ["12345678", "87654321"],
      );
      assert.ok(
        snapshot.headings.every(
          ({ identifierOverflow }) => identifierOverflow <= 1,
        ),
        JSON.stringify(snapshot.headings),
      );
      assert.deepEqual(
        snapshot.agentRows.map(({ identifier }) => identifier),
        ["12345678", "87654321"],
      );
      assert.deepEqual(
        snapshot.rows.map(({ identifier }) => identifier),
        ["00000001", "00000002", undefined],
      );
      assert.equal(new Set(snapshot.rows.map(({ title }) => title)).size, 1);
    }
    const evidence = {
      case: name,
      assertionsPassed: true,
      screenshot: name + ".png",
      ...snapshot,
    };
    await capture(overview, name);
    if (name === "d-terminal-first") {
      await page.evaluate(
        (item) =>
          window.backendSocket.emit("item/completed", {
            threadId: "legacy",
            turnId: item.turnId,
            item,
          }),
        active,
      );
      await agent.getByText("运行中", { exact: true }).waitFor();
      const afterHistory = await backgroundSidebarDom(page);
      assert.deepEqual(
        afterHistory.headings.map(({ scope }) => scope),
        scopes,
      );
      assert.equal(afterHistory.rows.length, 1);
      assert.equal(afterHistory.agentRows.length, 1);
      assertStaticHeadings(afterHistory.headings);
      assert.equal(afterHistory.agentRows[0].detailsButton, true);
      evidence.afterHistory = afterHistory;
    }
    snapshots.push(evidence);
    await writeFile(
      join(output, name + ".json"),
      JSON.stringify(evidence, null, 2),
    );
    console.log(
      `PASS ${name}: ${snapshot.rows.length} 个终端，${snapshot.agentRows.length} 个代理`,
    );
  }
  await button("显示侧栏").click();
  await button("收起侧栏").click();
  assert.ok(
    await button("显示侧栏").evaluate(
      (node) => node === document.activeElement,
    ),
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "evidence.json"),
    JSON.stringify(snapshots, null, 2),
  );
  console.log(
    "PASS background-sidebar-dom: 20 组视口、主题与缩放，委派、终端分区、代理完成后与空态",
  );
} finally {
  await context.close();
  await new Promise((close) => server.close(close));
  await rm(profile, { recursive: true, force: true });
}
