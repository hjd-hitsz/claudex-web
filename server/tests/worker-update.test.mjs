import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeRevision } from "../src/runtime-revision.mjs";
import { createWorkerHandoff } from "../src/updates/worker-handoff.mjs";
import { acquireLease } from "../src/updates/lease.mjs";
import { digest, cliIdentity } from "../src/updates/identity.mjs";
import {
  publishTarget,
  readTarget,
  targetPath,
} from "../src/updates/target.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "worker-update-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const config = {
    configDir: root,
    codexHome: join(root, "codex"),
    claudeHome: join(root, "claude"),
    upstreamUrl: "ws://localhost:8765",
  };
  return { root, config };
}
async function manifest(config, generation = 1) {
  const payload = { fixture: true };
  const target = { schema: 1, generation, payload, integrity: digest(payload) };
  await mkdir(join(config.configDir, "updates"), { recursive: true });
  await writeFile(targetPath(config), JSON.stringify(target));
  return target;
}
test("same entry refreshes code, root prompts and dependency identities", async (t) => {
  const { root } = await fixture(t);
  for (const dir of ["server/src", "shared", "prompt"])
    await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "package.json"), '{"version":"1"}');
  await writeFile(join(root, "server/src/account.mjs"), "old");
  const initial = await runtimeRevision("same", root);
  await writeFile(join(root, "server/src/account.mjs"), "new");
  const code = await runtimeRevision("same", root);
  assert.notEqual(code.hash, initial.hash);
  await writeFile(join(root, "prompt/secretary.md"), "updated prompt");
  const prompt = await runtimeRevision("same", root);
  assert.notEqual(prompt.hash, code.hash);
  await writeFile(join(root, "package-lock.json"), "changed installation");
  assert.notEqual((await runtimeRevision("same", root)).hash, prompt.hash);
});
test("deployment generations serialize publication, detect tampering and withdraw", async (t) => {
  const { config } = await fixture(t);
  const first = await publishTarget(config);
  const release = await acquireLease(targetPath(config));
  await assert.rejects(publishTarget(config), /另一部署/);
  await release();
  const second = await publishTarget(config);
  assert.equal(second.generation, first.generation + 1);
  const withdrawn = await publishTarget(config, { withdraw: true });
  assert.equal(withdrawn.withdrawn, true);
  assert.equal(withdrawn.generation, second.generation + 1);
  withdrawn.payload.configuration = "tampered";
  await writeFile(targetPath(config), JSON.stringify(withdrawn));
  await assert.rejects(readTarget(config), /摘要/);
});
test("handoff protects in-flight MCP/hook/conversation while preserving new work admission", async (t) => {
  const { root, config } = await fixture(t);
  const target = await manifest(config);
  let stopped = 0;
  let status = { activeTurns: { existing: "turn" } };
  const handoff = createWorkerHandoff({
    config,
    stateDir: root,
    actual: null,
    state: async () => ({ params: status }),
    flush: async () => {},
    shutdown: () => stopped++,
  });
  const finish = Promise.withResolvers();
  const hook = handoff.run("goal/hook", {}, () => finish.promise);
  const waiting = await handoff.prepare(target);
  assert.equal(waiting.protected, true);
  assert.equal(waiting.inflight, 1);
  assert.equal(
    await handoff.run("conversation/deliver", {}, async () => "accepted"),
    "accepted",
  );
  assert.equal(
    await handoff.run("rpc", { method: "turn/start" }, async () => "accepted"),
    "accepted",
  );
  assert.equal(
    await handoff.run("mcp/call", {}, async () => "completion"),
    "completion",
  );
  status = {};
  assert.equal((await handoff.prepare(target)).protected, true);
  finish.resolve();
  await hook;
  assert.equal(stopped, 0);
  await writeFile(
    targetPath(config),
    JSON.stringify({ ...target, generation: 2, withdrawn: true }),
  );
  await handoff.refresh();
  assert.equal(handoff.draining, false);
  assert.equal(
    await handoff.run("rpc", { method: "turn/start" }, async () => "accepted"),
    "accepted",
  );
});
test("atomic final check preserves work entering during a state read and admits only one successor", async (t) => {
  const { root, config } = await fixture(t);
  const target = await manifest(config);
  let reads = 0,
    stopped = 0;
  const handoff = createWorkerHandoff({
    config,
    stateDir: root,
    actual: null,
    state: async () => ({
      params:
        ++reads === 2
          ? { backgroundTasks: { native: { status: "running" } } }
          : {},
    }),
    flush: async () => {},
    shutdown: () => stopped++,
  });
  assert.equal((await handoff.prepare(target)).protected, true);
  assert.equal(stopped, 0);
  assert.equal((await handoff.prepare(target)).replaced, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, 1);
  const release = await acquireLease(root);
  assert.equal(await acquireLease(root), null);
  await release();
  const next = await acquireLease(root);
  assert.ok(next);
  await next();
});
test("CLI same-path bytes, version and symlink realpath are distinct update identities", async (t) => {
  const { root } = await fixture(t);
  for (const [name, version] of [
    ["a", "1.0.0"],
    ["b", "2.0.0"],
  ])
    await writeFile(join(root, name), `#!/bin/sh\necho ${version}\n`, {
      mode: 0o700,
    });
  const link = join(root, "agy");
  await symlink(join(root, "a"), link);
  const first = await cliIdentity(async () => link);
  await rm(link);
  await symlink(join(root, "b"), link);
  const next = await cliIdentity(async () => link);
  assert.notEqual(next.realpath, first.realpath);
  assert.equal(next.version, "2.0.0");
  await writeFile(join(root, "b"), "#!/bin/sh\necho 2.0.0\n# updated bytes\n");
  assert.notEqual((await cliIdentity(async () => link)).hash, next.hash);
  assert.match(await readFile(join(root, "b"), "utf8"), /updated/);
});

test("deployment gate rejects mixed generations, missing enabled workers and invalid targets", async () => {
  const { deploymentStatus } = await import("../src/updates/status.mjs");
  const exchange = { generation: 2, phase: "synced" };
  const worker = { generation: 1, phase: "synced" };
  const status = {
    generation: 2,
    required: ["agy"],
    phase: "synced",
    components: { agy: worker },
  };
  assert.equal(deploymentStatus(status, exchange).phase, "updating");
  worker.generation = 2;
  assert.equal(deploymentStatus(status, exchange).phase, "synced");
  status.phase = "failed";
  assert.equal(deploymentStatus(status, exchange).phase, "failed");
  delete status.components.agy;
  status.phase = "synced";
  assert.equal(deploymentStatus(status, exchange).phase, "updating");
});

test("failed initialization invalidates accepted identity and permits retrying the same target", async (t) => {
  const { root, config } = await fixture(t);
  const target = await manifest(config);
  let accepted = { generation: target.generation, integrity: target.integrity };
  let stopped = 0;
  const handoff = createWorkerHandoff({
    config,
    stateDir: root,
    actual: () => accepted,
    state: async () => ({ params: {} }),
    flush: async () => {},
    shutdown: () => stopped++,
  });
  assert.equal((await handoff.prepare(target)).replaced, false);
  accepted = null;
  assert.equal((await handoff.prepare(target)).replaced, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, 1);
});
