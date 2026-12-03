import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conversationServerName,
  legacyConversationServerNames,
  conversationToolName,
} from "../src/conversation-manager/names.mjs";
import { claudeConversationServerName } from "../src/conversation-manager/tools.mjs";
import {
  codexConversationMcpName,
  codexConversationToolParams,
} from "../src/backends/codex/conversation-tools.mjs";
import { agyConversationServerName } from "../src/backends/agy/conversation-delivery.mjs";
import { createAcpSessions } from "../src/backends/agy/acp-session.mjs";
import {
  claudeConversationOptions,
  conversationToolGuard,
} from "../src/backends/claude/conversation-tools.mjs";
import { createConversationManager } from "../src/conversation-manager/manager.mjs";
import { acceptDelegation } from "../src/backends/delegation/delegation-store.mjs";
import { receiveIpc, sendIpc } from "../src/backends/agy/worker-ipc.mjs";
import {
  formatConversationMessage,
  conversationMessageItem,
} from "../src/conversation-manager/message.mjs";
import { projectCodexDeliveryItem } from "../src/backends/codex/delivery-projection.mjs";

const input = {
  request: "Inspect fixture",
  request_id: "inspect",
  scope: "research",
};
async function root(t) {
  const directory = await mkdtemp(join(tmpdir(), "conversation-names-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function mcp(t, script, args = [], env = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let sequence = 0;
  let errorLog = "";
  child.stderr.on("data", (bytes) => {
    errorLog += bytes;
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const packet = JSON.parse(line);
    const call = pending.get(packet.id);
    if (!call) return;
    clearTimeout(call.timeout);
    pending.delete(packet.id);
    if (packet.error) call.reject(new Error(JSON.stringify(packet.error)));
    else call.resolve(packet.result);
  });
  t.after(async () => {
    lines.close();
    const closed = once(child, "close");
    child.kill();
    await closed;
  });
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(
        () => reject(new Error("MCP timeout " + errorLog)),
        5000,
      );
      pending.set(id, { resolve, reject, timeout });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
}
function acceptance(directory) {
  const data = { tasks: {}, receipts: {}, notices: {} };
  const names = [];
  const accept = (name, args, target = "claude") => {
    names.push(name);
    return acceptDelegation(data, {
      parent: {
        id: "parent",
        sourceRuntime: "fixture-runtime",
        sourceName: "Fixture",
        cwd: directory,
      },
      turn: { id: "turn" },
      target,
      snapshot: {},
      input: args,
    });
  };
  return { data, names, accept };
}

test("Codex, Claude SDK and agy export the same canonical namespace", async () => {
  assert.equal(conversationServerName, "claudex_conversation");
  for (const name of [
    codexConversationMcpName,
    claudeConversationServerName,
    agyConversationServerName,
  ])
    assert.equal(name, conversationServerName);
  const params = codexConversationToolParams(
    "thread/start",
    {},
    { socketPath: "fixture" },
    true,
  );
  assert.deepEqual(Object.keys(params.config), [
    "mcp_servers.claudex_conversation",
  ]);
  const options = claudeConversationOptions(
    "parent",
    () => ({ turn: { id: "turn" } }),
    async () => ({}),
    "fixture",
  );
  assert.deepEqual(Object.keys(options.mcpServers), [conversationServerName]);
  const instance = options.mcpServers[conversationServerName].instance;
  assert.equal(instance.server._serverInfo.name, conversationServerName);
  const list = await instance.server._requestHandlers.get("tools/list")({
    method: "tools/list",
  });
  for (const name of legacyConversationServerNames)
    assert(!JSON.stringify(list).includes(name));
});

test(
  "Codex MCP initialize publishes canonical name and old qualified calls share bare acceptance",
  { timeout: 10000 },
  async (t) => {
    const directory = await root(t);
    const manager = createConversationManager({ configDir: directory });
    await manager.start();
    t.after(() => manager.close());
    const { accept, data, names } = acceptance(directory);
    const bound = manager.bindBackend(
      { id: "codex", type: "codex", dataDir: directory },
      () => ({}),
      undefined,
      (name, actor, args) => accept(name, args),
    );
    const rpc = mcp(t, "server/src/backends/codex/conversation-mcp.mjs", [], {
      CLAUDEX_CONVERSATION_ENDPOINT: JSON.stringify(
        bound.conversationToolEndpoint,
      ),
    });
    const initialized = await rpc("initialize", {
      protocolVersion: "2025-03-26",
    });
    assert.equal(initialized.serverInfo.name, conversationServerName);
    const list = await rpc("tools/list");
    for (const name of legacyConversationServerNames)
      assert(!JSON.stringify({ list, initialized }).includes(name));
    const calls = [
      "ask_claude",
      "mcp__claudex_conversation__ask_claude",
      ...legacyConversationServerNames.map(
        (name) => `mcp__${name}__ask_claude`,
      ),
      "mcp__claudex_conversations__delegate_task",
    ];
    let result;
    for (const name of calls) {
      const value = await rpc("tools/call", {
        name,
        arguments: input,
        _meta: {
          threadId: "parent",
          "x-codex-turn-metadata": { turn_id: "turn" },
        },
      });
      assert.equal(value.isError, undefined);
      result ??= value;
      assert.deepEqual(value, result);
    }
    assert.equal(Object.keys(data.tasks).length, 1);
    assert(names.every((name) => name === "ask_claude"));
  },
);

test(
  "agy MCP initialize publishes canonical name and accepts old client prefixes through the same IPC path",
  { timeout: 10000 },
  async (t) => {
    const directory = await root(t);
    const path = join(directory, "worker.sock");
    const sockets = new Set();
    const { accept, data, names } = acceptance(directory);
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      receiveIpc(socket, ({ id, method, params }) => {
        let result = {};
        if (method === "mcp/list")
          result = ["codex", "claude", "read_delegation_step", "thread_chat"];
        if (method === "mcp/call")
          result = accept(params.tool, params.input, "codex");
        sendIpc(socket, { id, result });
      });
    });
    server.listen(path);
    await once(server, "listening");
    await chmod(path, 0o600);
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    });
    const rpc = mcp(t, "server/src/backends/agy/delegation-mcp.mjs", [
      path,
      "fixture-token",
    ]);
    const initialized = await rpc("initialize", {
      protocolVersion: "2025-03-26",
    });
    assert.equal(initialized.serverInfo.name, conversationServerName);
    const list = await rpc("tools/list");
    assert(list.tools.some(({ name }) => name === "ask_codex"));
    for (const name of legacyConversationServerNames)
      assert(!JSON.stringify({ initialized, list }).includes(name));
    let result;
    for (const name of [
      "ask_codex",
      ...legacyConversationServerNames.map((name) => `mcp__${name}__ask_codex`),
      "mcp_claudex_delegation_ask_codex",
    ]) {
      const value = await rpc("tools/call", { name, arguments: input });
      assert.equal(value.isError, undefined);
      result ??= value;
      assert.deepEqual(value, result);
    }
    assert.equal(Object.keys(data.tasks).length, 1);
    assert(names.every((name) => name === "ask_codex"));
  },
);

test("agy ACP new and resume register only the canonical namespace", async (t) => {
  const directory = await root(t);
  const calls = [];
  const sessions = createAcpSessions({
    store: {},
    getBackend: () => ({ stateDir: directory }),
    socket: join(directory, "worker.sock"),
    execution: {},
    emit: () => {},
    createClient: () => ({
      async call(method, params) {
        if (method === "initialize")
          return {
            protocolVersion: 1,
            agentCapabilities: {
              sessionCapabilities: { resume: {}, close: {} },
            },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          };
        calls.push({ method, params });
        return {
          sessionId: params.sessionId ?? "new-native",
          configOptions: [],
        };
      },
      close() {},
    }),
  });
  t.after(() => sessions.close());
  await sessions.open({ id: "new", cwd: directory }, "fixture-role");
  await sessions.open(
    { id: "resumed", cwd: directory, nativeId: "old-native" },
    "fixture-role",
  );
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["session/new", "session/resume"],
  );
  for (const { params } of calls)
    assert.deepEqual(
      params.mcpServers.map(({ name }) => name),
      [conversationServerName],
    );
});

test("Claude gateway normalizes old qualified names and protects them with the same subagent guard", async (t) => {
  const directory = await root(t);
  const manager = createConversationManager({ configDir: directory });
  await manager.start();
  t.after(() => manager.close());
  const { accept, names, data } = acceptance(directory);
  const bound = manager.bindBackend(
    { id: "claude", type: "claude", dataDir: directory },
    () => ({}),
    undefined,
    (name, actor, args) => accept(name, args, "codex"),
  );
  let result;
  for (const name of [
    "ask_codex",
    ...legacyConversationServerNames.map(
      (server) => `mcp__${server}__ask_codex`,
    ),
  ]) {
    const value = await bound.callConversationTool(
      { threadId: "parent", turnId: "turn" },
      name,
      input,
    );
    result ??= value;
    assert.deepEqual(value, result);
  }
  const guard = conversationToolGuard();
  for (const server of [
    conversationServerName,
    ...legacyConversationServerNames,
  ])
    assert(new RegExp(guard.matcher).test(`mcp__${server}__ask_codex`));
  assert.equal(Object.keys(data.tasks).length, 1);
  assert(names.every((name) => name === "ask_codex"));
  assert.equal(
    conversationToolName("mcp__unrelated__ask_codex"),
    "mcp__unrelated__ask_codex",
  );
});

test("old namespace history keeps its original guidance and projects as the same peer message", () => {
  const message = {
    id: "019b24a3-c0ae-7442-80d1-91782eada665",
    from: { runtimeId: "a".repeat(32), threadId: "source" },
    to: { runtimeId: "b".repeat(32), threadId: "target" },
    body: "Fixture body",
  };
  for (const namespace of [
    conversationServerName,
    ...legacyConversationServerNames,
  ]) {
    const output = formatConversationMessage(message, namespace);
    const item = {
      id: "output",
      type: "functionCallOutput",
      namespace,
      name: "thread_chat_message",
      output,
    };
    assert.equal(projectCodexDeliveryItem(item).type, "peerMessage");
    assert.equal(
      conversationMessageItem(item, output, {
        serverName: conversationServerName,
      }).body,
      message.body,
    );
    assert.equal(item.output, output);
  }
});
