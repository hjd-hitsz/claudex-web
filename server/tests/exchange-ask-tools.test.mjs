import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversationManager } from "../src/conversation-manager/manager.mjs";
import { acceptDelegation } from "../src/backends/delegation/delegation-store.mjs";
import {
  claudeConversationOptions,
  conversationToolGuard,
} from "../src/backends/claude/conversation-tools.mjs";
import {
  conversationToolsFor,
  conversationArguments,
} from "../src/conversation-manager/tools.mjs";

const request = {
  request: "Inspect fixture",
  request_id: "fixture-request",
  scope: "research",
  taskSummary: "Inspect",
};
async function fixture(t, source) {
  const configDir = await mkdtemp(join(tmpdir(), "exchange-tools-"));
  const manager = createConversationManager({ configDir });
  await manager.start();
  t.after(async () => {
    await manager.close();
    await rm(configDir, { force: true, recursive: true });
  });
  const data = { tasks: {}, receipts: {}, notices: {} };
  const names = [];
  const bound = manager.bindBackend(
    { id: source, type: source, dataDir: configDir },
    () => ({}),
    undefined,
    (name, actor, input) => {
      names.push(name);
      return acceptDelegation(data, {
        parent: {
          id: actor.threadId,
          sourceRuntime: actor.runtimeId,
          cwd: configDir,
          sourceName: source,
        },
        turn: { id: actor.turnId },
        target: source === "codex" ? "claude" : "codex",
        snapshot: {},
        input,
      });
    },
  );
  return { bound, data, names };
}

for (const [source, canonical] of [
  ["codex", "ask_claude"],
  ["claude", "ask_codex"],
]) {
  test(`${source}: public catalog uses ${canonical}, legacy and canonical calls share acceptance and deduplication`, async (t) => {
    const { bound, data, names } = await fixture(t, source);
    const tools = conversationToolsFor(source);
    assert(tools.some(({ name }) => name === canonical));
    assert(!JSON.stringify(tools).includes("delegate_task"));
    assert.deepEqual(
      conversationArguments("delegate_task", request),
      conversationArguments(canonical, request),
    );
    const actor = { threadId: "parent", turnId: "turn" };
    const current = await bound.callConversationTool(actor, canonical, request);
    const old = await bound.callConversationTool(
      actor,
      "delegate_task",
      request,
    );
    assert.deepEqual(old, current);
    assert.deepEqual(names, [canonical, canonical]);
    assert.equal(Object.keys(data.tasks).length, 1);
    assert.equal(data.tasks[current.task_id].steps.length, 1);
    await assert.rejects(
      bound.callConversationTool(
        actor,
        source === "codex" ? "ask_codex" : "ask_claude",
        request,
      ),
      /发起端不匹配/,
    );
    await assert.rejects(
      bound.callConversationTool(actor, "delegate_task", {
        ...request,
        request: "Changed",
      }),
      /请求 ID/,
    );
  });
}

test("Codex stdio MCP advertises only the canonical ask name and accepts the receive-only alias", async (t) => {
  const { bound, data } = await fixture(t, "codex");
  const child = spawn(
    process.execPath,
    ["server/src/backends/codex/conversation-mcp.mjs"],
    {
      env: {
        ...process.env,
        CLAUDEX_CONVERSATION_ENDPOINT: JSON.stringify(
          bound.conversationToolEndpoint,
        ),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => child.kill());
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message.result);
  });
  let sequence = 0;
  function rpc(method, params) {
    const id = ++sequence;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  }
  const list = await rpc("tools/list");
  assert(list.tools.some(({ name }) => name === "ask_claude"));
  assert(!JSON.stringify(list).includes("delegate_task"));
  const call = (name) =>
    rpc("tools/call", {
      name,
      arguments: request,
      _meta: {
        threadId: "parent",
        "x-codex-turn-metadata": { turn_id: "turn" },
      },
    });
  const current = await call("ask_claude");
  const legacy = await call("delegate_task");
  assert.equal(current.isError, undefined);
  assert.deepEqual(legacy, current);
  assert.equal(Object.keys(data.tasks).length, 1);
});

test("Claude SDK MCP list and handler use ask_codex; ordinary sessions omit it and hooks protect the old prefix", async () => {
  const calls = [];
  const call = async (...args) => {
    calls.push(args);
    return { task_id: "fixture", status: "accepted" };
  };
  const current = () => ({ turn: { id: "turn" } });
  const options = claudeConversationOptions(
    "parent",
    current,
    call,
    "fixture-role",
  );
  // Exercise the installed SDK's MCP handlers without starting a model or network client.
  const instance = options.mcpServers.claudex_conversation.instance;
  const list = await instance.server._requestHandlers.get("tools/list")({
    method: "tools/list",
  });
  assert(list.tools.some(({ name }) => name === "ask_codex"));
  assert(!JSON.stringify(list).includes("delegate_task"));
  const result = await instance._registeredTools.ask_codex.handler(request);
  assert.equal(result.isError, undefined);
  assert.equal(calls[0][1], "ask_codex");
  assert.deepEqual(calls[0][0], { threadId: "parent", turnId: "turn" });
  const ordinary = claudeConversationOptions("parent", current, call).mcpServers
    .claudex_conversation.instance;
  const ordinaryList = await ordinary.server._requestHandlers.get("tools/list")(
    { method: "tools/list" },
  );
  assert(!ordinaryList.tools.some(({ name }) => name.startsWith("ask_")));
  const hook = conversationToolGuard();
  for (const name of ["ask_codex", "delegate_task"])
    assert(new RegExp(hook.matcher).test("mcp__claudex_conversation__" + name));
});
