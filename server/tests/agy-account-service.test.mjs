import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeNodeCli } from "../../tests/helpers/node-cli.mjs";
import {
  createAgyAccountService,
  collectAgyAccount,
} from "../src/backends/agy/account.mjs";

const script = fileURLToPath(
  new URL("../../tests/helpers/agy-account-cli.mjs", import.meta.url),
);
async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), "agy-account-service-"));
  const launch = join(stateDir, "launch");
  await mkdir(launch);
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const executable = await writeNodeCli(join(stateDir, "agy"), script);
  let clock = 0;
  const service = createAgyAccountService(() => ({ executable, stateDir }), {
    now: () => clock,
    collect: (backend, signal, read) =>
      collectAgyAccount(
        backend,
        AbortSignal.any([signal, AbortSignal.timeout(1500)]),
        read,
      ),
  });
  t.after(() => service.close());
  return {
    service,
    advance: (ms) => (clock += ms),
    write: (fields = {}) =>
      writeFile(
        join(launch, "fixture.json"),
        JSON.stringify({
          statusline: { email: "first@fixture.invalid" },
          ...fields,
        }),
      ),
    starts: async () =>
      (await readFile(join(launch, "starts.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse),
  };
}

test("concurrent readers share one PTY and one usage process; refresh reuses quota", async (t) => {
  const f = await fixture(t);
  await f.write();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => f.service.read({})),
  );
  assert(results.every((r) => r.account.status === "ready"));
  assert.equal((await f.service.quota.read()).status, "empty");
  assert.equal((await f.starts()).length, 2);
  await f.service.read({ refreshIdentity: true });
  await f.service.quota.read();
  assert.equal((await f.starts()).length, 4);
});

test("forced timeout stays stale during backoff; account invalidation discards old email", async (t) => {
  const f = await fixture(t);
  await f.write();
  const first = (await f.service.read({})).account;
  await f.write({ identityTimeout: true });
  assert.equal(
    (await f.service.read({ refreshIdentity: true })).account.status,
    "stale",
  );
  const starts = (await f.starts()).length;
  for (let i = 0; i < 5; i++) {
    const result = (await f.service.read({})).account;
    assert.equal(result.status, "stale");
    assert.equal(result.observedAt, first.observedAt);
  }
  assert.equal((await f.starts()).length, starts);
  f.advance(5001);
  assert.equal((await f.service.read({})).account.status, "stale");
  assert.equal((await f.starts()).length, starts + 2);
  const invalid = (await f.service.read({ invalidateIdentity: true })).account;
  assert.equal(invalid.email, undefined);
  assert.equal(invalid.status, "unavailable");
  assert.equal((await f.service.quota.read()).status, "empty");
});

test("native auth failures override cached statusline email and quota failures remain independent", async (t) => {
  const f = await fixture(t);
  await f.write();
  await f.service.read({});
  for (const [fields, status, authMode] of [
    [{ authError: true }, "authRequired", undefined],
    [{ apiKey: true }, "unavailable", "apiKey"],
  ]) {
    await f.write(fields);
    const account = (await f.service.read({ invalidateIdentity: true }))
      .account;
    assert.equal(account.status, status);
    assert.equal(account.authMode, authMode);
    assert.equal(account.email, undefined);
    assert.equal((await f.service.quota.read()).status, "failed");
  }
  await f.write({ quotaError: true });
  const account = (await f.service.read({ invalidateIdentity: true })).account;
  assert.equal(account.status, "ready");
  assert.equal((await f.service.quota.read()).status, "failed");
  await f.write({ statusline: { email: "next@fixture.invalid" } });
  assert.equal(
    (await f.service.read({ invalidateIdentity: true })).account.email,
    "next@fixture.invalid",
  );
  assert.equal((await f.service.quota.read()).status, "empty");
});

test("discovering another email discards quota retained from the previous account", async (t) => {
  const f = await fixture(t);
  await f.write({
    report: {
      status: "SUCCESS",
      command: {
        data: {
          groups: [{ buckets: [{ id: "gemini-5h", remaining_fraction: 0.8 }] }],
        },
      },
    },
  });
  await f.service.read({});
  assert.equal((await f.service.quota.read()).status, "ready");
  await f.write({
    statusline: { email: "next@fixture.invalid" },
    quotaError: true,
  });
  f.advance(55001);
  const next = (await f.service.read({})).account;
  assert.equal(next.email, "next@fixture.invalid");
  const quota = await f.service.quota.read();
  assert.equal(quota.status, "failed");
  assert.equal(quota.rateLimits, undefined);
});

test("PTY提前退出与空statusline保留邮箱和观测时间，出现新邮箱才替换", async (t) => {
  const f = await fixture(t);
  await f.write();
  const first = (await f.service.read({})).account;
  for (const fields of [
    { earlyExit: true },
    { statusline: {}, emptyExit: true },
  ]) {
    await f.write(fields);
    f.advance(55001);
    const stale = (await f.service.read({ refreshIdentity: true })).account;
    assert.equal(stale.status, "stale");
    assert.equal(stale.email, first.email);
    assert.equal(stale.observedAt, first.observedAt);
    assert.match(stale.error, /未返回有效身份/);
    console.log(JSON.stringify({ scenario: fields, account: stale }));
  }
  await f.write({ statusline: { email: "next@fixture.invalid" } });
  f.advance(55001);
  assert.equal(
    (await f.service.read({ refreshIdentity: true })).account.email,
    "next@fixture.invalid",
  );
});
