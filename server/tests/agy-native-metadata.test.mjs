import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  saveNativeMetadata,
  readNativeMetadata,
} from "../src/backends/agy/native-metadata.mjs";
import { createAcpBootstrap } from "../src/backends/agy/acp-bootstrap.mjs";
import { preflightAgy } from "../src/updates/agy-preflight.mjs";
const initialize = {
  protocolVersion: 1,
  agentInfo: { version: "fixture" },
  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
};
const catalogue = {
  models: [{ id: "fixture" }],
  commands: [],
  model: "fixture",
};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "agy-native-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = { id: "agy", stateDir: root, proxy: { mode: "off" } };
  const executable = join(root, "native");
  await writeFile(executable, "original");
  return { root, backend, executable };
}
test("handoff restores observed ACP and catalogue without starting a native process", async (t) => {
  const f = await fixture(t);
  await saveNativeMetadata(f.backend, f.executable, initialize, catalogue);
  assert.equal(
    (await stat(join(f.root, "native-metadata.json"))).mode & 0o777,
    0o600,
  );
  const saved = await readNativeMetadata(f.backend, f.executable);
  assert.deepEqual(saved.initialize, initialize);
  const runtime = createAcpBootstrap({
    getBackend: () => f.backend,
    spawn: () => assert.fail("no native startup during cached handoff"),
    emit: () => {},
  });
  t.after(() => runtime.close());
  assert.equal(await runtime.connect(f.executable), "fixture");
  assert.deepEqual((await runtime.catalogue()).models, catalogue.models);
  assert.equal(runtime.capabilities().loadSession, true);
  assert.equal(await preflightAgy(f.backend, f.executable), "fixture");
});
test("binary replacement, profile scope and altered evidence invalidate native metadata", async (t) => {
  const f = await fixture(t);
  assert.equal(await readNativeMetadata(f.backend, f.executable), null);
  await saveNativeMetadata(f.backend, f.executable, initialize, catalogue);
  assert.equal(
    await readNativeMetadata(
      { ...f.backend, proxy: { mode: "system" } },
      f.executable,
    ),
    null,
  );
  await writeFile(f.executable, "replacement");
  assert.equal(await readNativeMetadata(f.backend, f.executable), null);
  await saveNativeMetadata(f.backend, f.executable, initialize, catalogue);
  const path = join(f.root, "native-metadata.json");
  const record = JSON.parse(await readFile(path, "utf8"));
  record.payload.initialize.agentInfo.version = "forged";
  await writeFile(path, JSON.stringify(record));
  assert.equal(await readNativeMetadata(f.backend, f.executable), null);
});
