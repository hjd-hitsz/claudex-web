// Count real account RPC entry points and synthetic native CLI process starts.
// AGY_ACCOUNT_BASELINE selects an archived source tree for before/after evidence.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { writeNodeCli } from "../helpers/node-cli.mjs";
const root = resolve(process.env.AGY_ACCOUNT_BASELINE || ".");
const { createAccount } = await import(
  pathToFileURL(join(root, "client/src/application/account.js"))
);
const { createBackends } = await import(
  pathToFileURL(join(root, "client/src/application/backends.js"))
);
const { createAgyAccountService } = await import(
  pathToFileURL(join(root, "server/src/backends/agy/account.mjs"))
);
const script = fileURLToPath(
  new URL("../helpers/agy-account-cli.mjs", import.meta.url),
);
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const results = {};
for (const scenario of [
  "same-project-sessions",
  "cross-project",
  "cross-backend",
  "rapid-switches",
  "two-tabs",
]) {
  const stateDir = await mkdtemp(join(tmpdir(), "agy-account-count-"));
  const executable = await writeNodeCli(join(stateDir, "agy"), script);
  await mkdir(join(stateDir, "launch"));
  await writeFile(
    join(stateDir, "launch/fixture.json"),
    JSON.stringify({
      statusline: { email: "demo@fixture.invalid" },
      delay: 40,
    }),
  );
  const service = createAgyAccountService(() => ({ stateDir, executable }));
  const requests = [];
  function tab() {
    let state = {
      connected: true,
      backendId: "agy",
      providerId: "",
      cwd: "/one",
      backends: [
        { id: "agy", enabled: true, ready: true },
        { id: "codex", enabled: true, ready: true },
      ],
      models: [],
      modelChoices: [],
      current: { id: "one" },
    };
    const get = () => state,
      set = (patch) => (state = { ...state, ...patch });
    const rpc = async (method, p) => {
      requests.push({ method, p });
      if (method === "account/read")
        return p.backendId === "agy"
          ? service.read(p)
          : { account: { type: "chatgpt" } };
      if (method === "account/rateLimits/read") return service.quota.read();
      if (method === "model/list") return { data: [] };
      return {};
    };
    const transport = { connection: {} };
    const account = createAccount({ get, set, rpc, transport });
    const backends = createBackends({
      get,
      set,
      rpc,
      transport,
      refreshAccount: account.refreshAccount,
      models: { disconnect() {}, configure() {}, defaults: {} },
      report: (error) => {
        throw error;
      },
    });
    const enter = () =>
      Promise.all([
        backends.activateBackend("agy"),
        account.refreshAccount().then(account.refreshUsage),
      ]);
    return { get, set, account, backends, enter };
  }
  const starts = async () =>
    (await readFile(join(stateDir, "launch/starts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
  try {
    const one = tab();
    if (scenario === "two-tabs") {
      const two = tab();
      await Promise.all([one.enter(), two.enter()]);
      results[scenario] = {
        accountRead: requests.filter((r) => r.method === "account/read").length,
        nativeStarts: (await starts()).length,
      };
    } else {
      await one.enter();
      const cold = {
        accountRead: requests.filter((r) => r.method === "account/read").length,
        nativeStarts: (await starts()).length,
      };
      const previousRequests = requests.length,
        previousStarts = (await starts()).length;
      if (scenario === "same-project-sessions") {
        for (let i = 0; i < 10; i++)
          one.set({ current: { id: "session-" + i } });
      } else if (scenario === "cross-backend") {
        for (let i = 0; i < 5; i++) {
          await one.backends.activateBackend("codex");
          await one.enter();
        }
      } else {
        const tasks = [];
        for (let i = 0; i < 10; i++) {
          one.set({ cwd: "/project-" + i });
          const task = one.enter();
          if (scenario === "rapid-switches") tasks.push(task);
          else await task;
        }
        await Promise.all(tasks);
      }
      results[scenario] = {
        cold,
        accountRead: requests
          .slice(previousRequests)
          .filter((r) => r.method === "account/read" && r.p.backendId === "agy")
          .length,
        nativeStarts: (await starts()).length - previousStarts,
      };
    }
    if (!process.env.AGY_ACCOUNT_BASELINE) {
      assert.equal(
        results[scenario].nativeStarts,
        scenario === "two-tabs" ? 2 : 0,
      );
      assert.equal(
        results[scenario].accountRead,
        scenario === "two-tabs" ? 2 : scenario === "cross-backend" ? 5 : 0,
      );
    }
  } finally {
    service.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}
const output =
  process.env.AGY_ACCOUNT_COUNTS_OUTPUT ||
  ".cache/agy-account-fix/counts-after.json";
await mkdir(resolve(output, ".."), { recursive: true });
await writeFile(
  output,
  JSON.stringify(
    {
      root,
      iterations: {
        sessions: 10,
        projects: 10,
        backendRoundTrips: 5,
        rapid: 10,
        tabs: 2,
      },
      results,
    },
    null,
    2,
  ),
);
console.log(JSON.stringify({ output, results }, null, 2));
