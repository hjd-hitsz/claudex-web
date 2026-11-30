import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClaudeAdapter } from "../../server/src/backends/claude/adapter.mjs";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "claude-plugin-catalogue-"));
const cwd = join(root, "workspace");
const dataDir = join(root, "claude");
const marketplace = join(root, "marketplace");
const plugin = join(marketplace, "fixture", ".claude-plugin");
const executable = join(root, "claude-cli");
const log = join(root, "plugin-list.log");
const fail = join(dataDir, "plugin-list-fails");
const pluginId = "fixture@isolated";
const env = {
  CLAUDEX_FIXTURE_CLI: process.env.CLAUDE_EXECUTABLE || "claude",
  CLAUDEX_FIXTURE_LOG: log,
  CLAUDE_CONFIG_DIR: dataDir,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  ANTHROPIC_API_KEY: "fixture-key",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
};
Object.assign(process.env, env);
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

let adapter;
try {
  await Promise.all([
    mkdir(cwd),
    mkdir(dataDir),
    mkdir(plugin, { recursive: true }),
    mkdir(join(marketplace, ".claude-plugin"), { recursive: true }),
  ]);
  await writeFile(
    join(plugin, "plugin.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      description: "Isolated plugin",
    }),
  );
  await writeFile(
    join(marketplace, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "isolated",
      owner: { name: "Fixture" },
      plugins: [
        {
          name: "fixture",
          source: "./fixture",
          description: "Isolated plugin",
        },
      ],
    }),
  );
  await writeFile(log, "");
  await writeFile(
    executable,
    `#!/bin/sh
if [ "$1" = plugin ] && [ "$2" = list ]; then
  printf '%s\\n' "$*" >> "$CLAUDEX_FIXTURE_LOG"
  if [ -f "$CLAUDE_CONFIG_DIR/plugin-list-fails" ]; then
    echo "isolated plugin list failure" >&2
    exit 17
  fi
fi
exec "$CLAUDEX_FIXTURE_CLI" "$@"
`,
    { mode: 0o700 },
  );
  const cli = (...args) => exec(executable, args, { cwd, env: process.env });
  const change = async (...args) => {
    const { stdout } = await cli("plugin", ...args);
    console.log(JSON.stringify({ args, stdout: stdout.trim() }));
  };

  let response;
  let id = 0;
  adapter = createClaudeAdapter({
    backend: { id: "claude", executable, dataDir, stateDir: join(root, "web") },
    config: { defaultCwd: cwd },
    providers: { get: async () => null },
    send: (_client, message) => {
      response = message;
    },
    broadcast: () => {},
  });
  await adapter.connect();
  assert(adapter.ready, JSON.stringify(adapter.state().params.error));
  console.log(
    JSON.stringify({ version: adapter.state().params.runtimeVersion }),
  );
  async function rpc(method, params) {
    const requestId = ++id;
    await adapter.receive(null, { id: requestId, method, params });
    assert.equal(response.id, requestId);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  }
  async function read(label, count, call) {
    const runs = async () =>
      (await readFile(log, "utf8")).split("\n").filter(Boolean).length;
    const before = await runs();
    const result = await call();
    const executions = (await runs()) - before;
    assert.equal(executions, count, label);
    console.log(JSON.stringify({ label, pluginListExecutions: executions }));
    return result;
  }
  const plugins = async (params) =>
    (await rpc("plugin/installed", params)).marketplaces.flatMap(
      (marketplace) => marketplace.plugins,
    );
  const fixture = (plugins) => plugins.find(({ id }) => id === pluginId);

  // The plugin command is configured to fail throughout all ordinary reads.
  await writeFile(fail, "");
  for (const method of [
    "model/list",
    "account/read",
    "mcpServerStatus/list",
    "skills/list",
  ])
    await read(method, 0, () => rpc(method));
  await rm(fail);

  await change("marketplace", "add", marketplace);
  assert.equal(
    fixture(await read("first plugin page read", 1, plugins)),
    undefined,
  );
  await read("repeat in TTL with normalized cwd", 0, () =>
    plugins({ cwd: cwd + "/." }),
  );
  await change("install", pluginId);
  assert.equal(fixture(await read("after install", 1, plugins)).enabled, true);
  await read("repeat after install", 0, plugins);
  await change("disable", pluginId);
  assert.equal(fixture(await read("after disable", 1, plugins)).enabled, false);
  await change("enable", pluginId);
  assert.equal(fixture(await read("after enable", 1, plugins)).enabled, true);
  await change("uninstall", pluginId);
  assert.equal(fixture(await read("after uninstall", 1, plugins)), undefined);
  await read("explicit plugin page refresh", 1, () =>
    plugins({ refresh: true }),
  );
  await read("repeat after explicit refresh", 0, plugins);

  await writeFile(fail, "");
  await read("plugin CLI failure", 1, () =>
    assert.rejects(plugins({ refresh: true }), /isolated plugin list failure/),
  );
  await read("MCP after plugin CLI failure", 0, () =>
    rpc("mcpServerStatus/list"),
  );
  await rm(fail);
  await read("plugin retry after failure", 1, plugins);
} finally {
  adapter?.close();
  await rm(root, { recursive: true, force: true });
}
