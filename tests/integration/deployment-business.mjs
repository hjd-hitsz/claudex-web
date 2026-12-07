import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig } from "../../server/src/config.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { createProviders } from "../../server/src/backends/providers.mjs";
import { publishTarget } from "../../server/src/updates/target.mjs";
import { createExchangeServiceClient } from "../../server/src/exchange/service-client.mjs";
import { stopExchangeFixture } from "../helpers/exchange-fixture.mjs";

// CLI discovery searches beside the running Node before PATH. A copied runtime
// keeps discovery fully isolated from globally installed native clients.
if (!process.env.DEPLOYMENT_FIXTURE_NODE) {
  const runtime = await mkdtemp(join(tmpdir(), "deployment-node-"));
  try {
    await copyFile(process.execPath, join(runtime, "node"));
    execFileSync(
      join(runtime, "node"),
      [...process.execArgv, process.argv[1]],
      {
        stdio: "inherit",
        env: { ...process.env, DEPLOYMENT_FIXTURE_NODE: runtime },
      },
    );
  } finally {
    await rm(runtime, { recursive: true, force: true });
  }
  process.exit();
}

const output = resolve(
  process.env.BUSINESS_PROOF_DIR || ".cache/deployment-business-fix",
);
await mkdir(output, { recursive: true });
const observed = [];
for (const scenario of ["provider", "no-account", "reject", "malformed"]) {
  const root = await mkdtemp(join(tmpdir(), "deployment-business-"));
  const previous = { ...process.env };
  let exchange;
  let workerPid;
  const events = [];
  const config = readConfig({
    CLAUDEX_WEB_CONFIG_DIR: join(root, "config"),
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    DEFAULT_CWD: join(root, "workspace"),
  });
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    await mkdir(config.defaultCwd);
    await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
    await copyFile(
      "tests/helpers/deployment-claude-cli.mjs",
      join(bin, "claude"),
    );
    const { chmod } = await import("node:fs/promises");
    await chmod(join(bin, "claude"), 0o700);
    Object.assign(process.env, {
      PATH: bin + ":" + previous.PATH,
      HOME: root,
      XDG_RUNTIME_DIR: root,
    });
    const scenarioFile = join(config.defaultCwd, "scenario.json");
    await writeFile(scenarioFile, JSON.stringify({ mode: scenario }));
    const settings = createBackendConfiguration(config);
    await settings.save({ id: "codex", type: "codex", enabled: false });
    await settings.save({ id: "claude", type: "claude", enabled: true });
    if (scenario !== "no-account")
      await createProviders(settings).save({
        id: "fixture",
        backendId: "claude",
        name: "Fixture",
        protocol: "messages_compatible",
        baseUrl: "https://fixture.invalid",
        apiKey: "fixture-api-key",
        models: ["fixture-model"],
      });
    await publishTarget(config);
    exchange = createExchangeServiceClient({
      config,
      version: { version: "fixture" },
      send: () => {},
      broadcast: (event) => {
        if (event.method === "lan/updates/state")
          events.push(structuredClone(event.params));
      },
    });
    await exchange.connect();
    const terminal = async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (["synced", "failed"].includes(exchange.deploymentStatus().phase))
          return exchange.deploymentStatus();
        await delay(20);
      }
      throw new Error(JSON.stringify(exchange.deploymentStatus()));
    };
    const first = await terminal();
    workerPid = (await exchange.snapshot()).state.params.backends.find(
      (b) => b.id === "claude",
    ).runtime.pid;
    assert.equal(
      first.phase,
      scenario === "provider" ? "synced" : "failed",
      JSON.stringify(first),
    );
    if (scenario === "provider") {
      assert.deepEqual(first.components.exchange.businessPaths.claude, [
        { providerId: "", account: "unavailable", modelCount: 0 },
        {
          providerId: "fixture",
          account: "available",
          modelCount: 1,
          usage: "unsupported",
        },
      ]);
    } else {
      const error = first.components.exchange.error;
      assert.match(
        error,
        scenario === "no-account"
          ? /原生账户未登录.*配置供应商/
          : scenario === "reject"
            ? /fixture RPC denied/
            : /原生模型目录格式无效/,
      );
      assert.match(error, /重试验收/);
      // An unrelated real RPC and its state notifications retain the failed generation.
      await exchange.receive(
        {},
        {
          id: 1,
          method: "lan/providers/list",
          params: { backendId: "claude" },
        },
      );
      assert.equal(exchange.deploymentStatus().phase, "failed");
      await writeFile(scenarioFile, JSON.stringify({ mode: "provider" }));
      if (scenario === "no-account")
        await createProviders(settings).save({
          id: "fixture",
          backendId: "claude",
          name: "Fixture",
          protocol: "messages_compatible",
          baseUrl: "https://fixture.invalid",
          apiKey: "fixture-api-key",
          models: ["fixture-model"],
        });
      await exchange.receive({}, { id: 2, method: "lan/updates/retry" });
      const retried = await terminal();
      assert.equal(retried.phase, "synced", JSON.stringify(retried));
      assert.equal(exchange.deploymentStatus().generation, first.generation);
    }
    const trace = (await readFile(join(config.defaultCwd, "rpc.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.ok(
      trace.some((r) => r.provider && r.subtype === "list_models") ||
        scenario === "no-account",
    );
    observed.push({
      scenario,
      first,
      afterRetry: exchange.deploymentStatus(),
      workerPid,
      trace,
      events,
    });
    console.log(
      `${scenario}: first=${first.phase}, final=${exchange.deploymentStatus().phase}, explicitRetries=${scenario === "provider" ? 0 : 1}`,
    );
  } finally {
    if (!workerPid && exchange) {
      try {
        workerPid = (await exchange.snapshot()).state.params.backends.find(
          (b) => b.id === "claude",
        )?.runtime?.pid;
      } catch {}
    }
    await exchange?.close();
    await stopExchangeFixture(config.configDir);
    if (workerPid) {
      const command = await readFile(
        `/proc/${workerPid}/cmdline`,
        "utf8",
      ).catch(() => "");
      assert.ok(command.includes(join(config.configDir, "backends/claude")));
      process.kill(workerPid, "SIGTERM");
      const deadline = Date.now() + 5000;
      while (
        Date.now() < deadline &&
        (await readFile(`/proc/${workerPid}/stat`, "utf8").then(
          (s) => !s.split(" ")[2].includes("Z"),
          () => false,
        ))
      )
        await delay(20);
    }
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  }
}
await writeFile(
  join(output, "integration.json"),
  JSON.stringify(
    {
      scope:
        "Production Exchange, Claude Worker and installed Claude Agent SDK over real IPC; deterministic control-protocol CLI; no external model requests",
      observed,
    },
    null,
    2,
  ),
);
