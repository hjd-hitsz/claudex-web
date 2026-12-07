import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackendConfiguration } from "../src/backends/configuration.mjs";
import { validateDelegationSettings } from "../src/backends/delegation/settings.mjs";
import { delegationSnapshot } from "../src/exchange/delegation-snapshot.mjs";

const legacy = {
  delegates: { codex: { enabled: true, model: "old-model" } },
  delegationPrompts: [{ id: "old", name: "旧预设", content: "旧正文" }],
  delegationSourcePrompts: { codex: "old", claude: "", agy: "old" },
  secretaryPromptId: "old",
};
const top = validateDelegationSettings({
  delegates: {
    codex: { enabled: false },
    claude: {
      enabled: true,
      model: "user-model",
      effort: "high",
      providerId: "user-provider",
    },
  },
  delegationPrompts: [
    { id: "user", name: "用户预设", content: "保留用户正文" },
  ],
  delegationSourcePrompts: { codex: "user", claude: "" },
});
for (const format of ["mixed", "top", "legacy"]) {
  test(`委派配置 ${format}：顶层优先、旧字段清理、角色迁移与重复读取不写入`, async (t) => {
    const configDir = await mkdtemp(join(tmpdir(), "delegation-config-"));
    t.after(() => rm(configDir, { recursive: true, force: true }));
    const oldRole = join(configDir, "backends/agy/secretary.md");
    await mkdir(join(configDir, "backends/agy"), { recursive: true });
    await writeFile(oldRole, "用户角色正文\n");
    const input = {
      backends: [
        {
          id: "codex",
          type: "codex",
          enabled: true,
          delegates: { unrelated: "preserved" },
        },
        {
          id: "agy",
          type: "agy",
          enabled: false,
          ...(format !== "top" && legacy),
          custom: "preserved",
        },
      ],
      providers: [],
      ...(format !== "legacy" && { delegation: top }),
    };
    const path = join(configDir, "backends.json");
    await writeFile(path, JSON.stringify(input));
    const config = { configDir };
    const store = createBackendConfiguration(config);
    const results = await Promise.all([
      store.readDelegationSettings(),
      store.readDelegationSettings(),
    ]);
    const after = JSON.parse(await readFile(path, "utf8"));
    const { agy: discarded, ...sources } = legacy.delegationSourcePrompts;
    const expected =
      format === "legacy"
        ? validateDelegationSettings({
            ...legacy,
            delegationSourcePrompts: sources,
          })
        : top;
    assert.deepEqual(after.delegation, expected);
    assert.deepEqual(results[0], {
      ...expected,
      stateDir: join(configDir, "delegation"),
    });
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(after.backends[1], {
      id: "agy",
      type: "agy",
      enabled: false,
      custom: "preserved",
    });
    assert.deepEqual(after.backends[0], input.backends[0]);
    assert.equal(
      await readFile(join(configDir, "delegation/secretary.md"), "utf8"),
      "用户角色正文\n",
    );
    await assert.rejects(stat(oldRole), { code: "ENOENT" });
    const first = await readFile(path, "utf8"),
      firstStat = await stat(path);
    await createBackendConfiguration(config).readDelegationSettings();
    assert.equal(await readFile(path, "utf8"), first);
    assert.equal((await stat(path)).mtimeMs, firstStat.mtimeMs);
    if (process.env.DELEGATION_EVIDENCE_DIR) {
      await mkdir(process.env.DELEGATION_EVIDENCE_DIR, { recursive: true });
      await writeFile(
        join(process.env.DELEGATION_EVIDENCE_DIR, `${format}.json`),
        JSON.stringify(
          {
            before: input,
            after,
            secondReadIdentical: true,
            mtimeUnchanged: true,
            roleMoved: true,
          },
          null,
          2,
        ),
      );
    }
  });
}

test("顶层已有角色时保留新角色与旧角色内容", async (t) => {
  const configDir = await mkdtemp(join(tmpdir(), "delegation-role-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  await mkdir(join(configDir, "backends/agy"), { recursive: true });
  await mkdir(join(configDir, "delegation"));
  await writeFile(join(configDir, "backends/agy/secretary.md"), "旧角色");
  await writeFile(join(configDir, "delegation/secretary.md"), "新角色");
  await createBackendConfiguration({ configDir }).readDelegationSettings();
  assert.equal(
    await readFile(join(configDir, "delegation/secretary.md"), "utf8"),
    "新角色",
  );
  const backup = (await readdir(join(configDir, "delegation"))).find((name) =>
    name.startsWith("secretary.legacy-"),
  );
  assert.equal(
    await readFile(join(configDir, "delegation", backup), "utf8"),
    "旧角色",
  );
});

test("旧 Exchange 快照补充有效配置并立即就绪，新快照使用执行端实际配置", () => {
  const old = {
    method: "lan/state",
    params: { ready: true, protocolVersion: 2 },
  };
  const compatible = delegationSnapshot(old, top);
  assert.equal(compatible.params.delegationSettingsStatus, "ready");
  assert.deepEqual(compatible.params.delegationSettings, top);
  assert.equal(old.params.delegationSettings, undefined);
  const current = {
    method: "lan/state",
    params: { ...old.params, delegationSettings: top },
  };
  assert.equal(delegationSnapshot(current, legacy), current);
});
