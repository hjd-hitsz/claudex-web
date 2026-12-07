import assert from "node:assert/strict";
import test from "node:test";
import { writeNodeCli } from "../../tests/helpers/node-cli.mjs";
import {
  createAgyAccount,
  projectAgyAccount,
  agyAuthenticationFailure,
} from "../src/backends/agy/account.mjs";
import { createAgyQuota, projectAgyQuota } from "../src/backends/agy/quota.mjs";

const backend = { executable: "agy", stateDir: "/fixture/agy" };
const report = {
  status: "SUCCESS",
  command: {
    data: {
      groups: [
        {
          name: "Gemini",
          buckets: [
            {
              id: "gemini-5h",
              remaining_fraction: 0.75,
              reset_time: "2026-12-07T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

test("usage JSON preserves partial/empty/failed and rejects terminal text", () => {
  assert.equal(projectAgyQuota(report).rateLimits.windows[0].usedPercent, 25);
  const partial = structuredClone(report);
  partial.command.data.groups[0].buckets.push({
    id: "bad",
    remaining_fraction: 2,
  });
  assert.equal(projectAgyQuota(partial).status, "partial");
  partial.command.data.groups[0].buckets.shift();
  assert.equal(projectAgyQuota(partial).status, "failed");
  partial.command.data.groups = [];
  assert.equal(projectAgyQuota(partial).status, "empty");
  assert.throws(() => projectAgyQuota({ quota: {} }), /usage JSON/);
});

test("quota calls usage --json with bounded output and keeps stale snapshot on timeout", async () => {
  let clock = 0,
    calls = 0,
    fail = false;
  const quota = createAgyQuota(() => backend, {
    now: () => clock,
    execute: async (file, args, options) => {
      calls++;
      assert.equal(file, "agy");
      assert.deepEqual(args, ["usage", "--json"]);
      assert.equal(options.timeout, 12000);
      assert.equal(options.maxBuffer, 1024 * 1024);
      if (fail) throw new Error("timeout");
      return { stdout: JSON.stringify(report) };
    },
  });
  const first = await quota.read();
  assert.equal((await quota.read()).status, "ready");
  assert.equal(calls, 1);
  clock = 55001;
  fail = true;
  const stale = await quota.read();
  assert.equal(stale.status, "stale");
  assert.deepEqual(stale.rateLimits, first.rateLimits);
  quota.invalidate();
  assert.equal((await quota.read()).status, "failed");
  quota.close();
});

test("native identity projects email only, authenticating, API key and 401", () => {
  for (const email of ["cached@fixture.invalid", "live@fixture.invalid"]) {
    const result = projectAgyAccount({
      email,
      agentState: "initializing",
      access_token: "must-not-copy",
    });
    assert.equal(result.email, email);
    assert.equal(result.status, "ready");
    assert.equal(result.identitySource, "native-statusline");
    assert(!("access_token" in result));
    assert(!("quota" in result));
    assert(result.observedAt);
  }
  assert.equal(
    projectAgyAccount({ agentState: "authenticating" }).status,
    "loading",
  );
  assert.equal(projectAgyAccount({}).status, "unavailable");
  assert.equal(
    agyAuthenticationFailure({
      stderr: "usage is not available with a Gemini API key",
    }).authMode,
    "apiKey",
  );
  assert.equal(
    agyAuthenticationFailure({ stderr: "HTTP 401" }).status,
    "authRequired",
  );
  assert.equal(
    agyAuthenticationFailure({ stderr: "network timeout" }),
    undefined,
  );
});

test("identity timeout preserves observedAt as stale; account switch discards the previous generation", async () => {
  let clock = 0,
    fail = false,
    selected = backend;
  const waiting = [];
  const identity = createAgyAccount(() => selected, {
    now: () => clock,
    collect: async () => {
      if (fail) throw new Error("timeout");
      return new Promise((resolve) => waiting.push(resolve));
    },
  });
  const first = identity.read();
  await Promise.resolve();
  waiting.shift()(projectAgyAccount({ email: "first@fixture.invalid" }));
  const ready = (await first).account;
  fail = true;
  assert.equal((await identity.read({ force: true })).account.status, "stale");
  assert.equal((await identity.read()).account.email, ready.email);
  clock = 55001;
  fail = true;
  const stale = (await identity.read()).account;
  assert.equal(stale.status, "stale");
  assert.equal(stale.email, ready.email);
  assert.equal(stale.observedAt, ready.observedAt);
  fail = false;
  clock += 10001;
  const old = identity.read({ force: true });
  await Promise.resolve();
  const releaseOld = waiting.shift();
  selected = { ...backend, stateDir: "/fixture/other" };
  const next = identity.read();
  await Promise.resolve();
  waiting.shift()(projectAgyAccount({ email: "next@fixture.invalid" }));
  assert.equal((await next).account.email, "next@fixture.invalid");
  releaseOld(projectAgyAccount({ email: "old@fixture.invalid" }));
  assert.equal((await old).account.status, "unavailable");
  assert.equal((await identity.read()).account.email, "next@fixture.invalid");
  identity.invalidate();
  fail = true;
  assert.equal((await identity.read()).account.email, undefined);
  identity.close();
});

test("identity collector uses private allowlist output and kills its PTY on completion/abort", async (t) => {
  const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } =
    await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { collectAgyAccount } = await import("../src/backends/agy/account.mjs");
  const root = await mkdtemp(join(tmpdir(), "agy-account-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "launch");
  await mkdir(cwd);
  const backend = {
    stateDir: root,
    executable: await writeNodeCli(
      join(root, "agy"),
      fileURLToPath(
        new URL("../../tests/helpers/agy-account-cli.mjs", import.meta.url),
      ),
    ),
  };
  const write = (statusline, authError = false) =>
    writeFile(
      join(cwd, "fixture.json"),
      JSON.stringify({ statusline, authError }),
    );
  await write({
    email: "safe@fixture.invalid",
    agent_state: "initializing",
    access_token: "SYNTHETIC_DO_NOT_SAVE",
    quota: { gemini: 99 },
  });
  const ready = await collectAgyAccount(backend, new AbortController().signal);
  assert.equal(ready.email, "safe@fixture.invalid");
  assert(!JSON.stringify(ready).includes("SYNTHETIC_DO_NOT_SAVE"));
  const pid = Number(await readFile(join(cwd, "pty.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(await readdir(root), ["agy", "launch"]);
  await write({ agent_state: "authenticating" });
  await assert.rejects(
    collectAgyAccount(backend, AbortSignal.timeout(250)),
    /取消/,
  );
  assert.deepEqual(await readdir(root), ["agy", "launch"]);
  await write({ email: "cached@fixture.invalid" }, true);
  assert.equal(
    (await collectAgyAccount(backend, new AbortController().signal)).status,
    "authRequired",
  );
});
