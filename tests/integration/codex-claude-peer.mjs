import { verifyImportedClaudePeer } from "./claude-imported-peer.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createClaudeAdapter } from "../../server/src/backends/claude/adapter.mjs";
import { messagesServer } from "../helpers/claude-messages-server.mjs";

export async function verifyCodexClaudePeers({
  manager,
  root,
  cwd,
  webCall,
  tool,
  until,
  complete,
  modelSaw,
  peerInput,
  codexStatus,
  nativeSend,
  readCodex,
}) {
  const terminal = "跨端原生夹具";
  const chatName = "mcp__claudex_conversation__thread_chat";
  const readName = "mcp__claudex_conversation__read_thread";
  const listName = "mcp__claudex_conversation__list_active_threads";
  let codexAddress;
  let nativeRead;
  let claude;
  let sequence = 0;
  const events = [];
  const use = (name, input, id) => [{ type: "tool_use", id, name, input }];
  const fixture = await messagesServer((body) => {
    const userMessages = body.messages.filter(({ role }) => role === "user");
    const blocks = (message) =>
      Array.isArray(message?.content)
        ? message.content
        : [{ type: "text", text: message?.content || "" }];
    const last = blocks(userMessages.at(-1));
    const result = last.find(({ type }) => type === "tool_result");
    if (result?.tool_use_id === "toolu_read_cross") {
      assert.equal(Boolean(result.is_error), false, JSON.stringify(result));
      nativeRead = JSON.parse(result.content[0].text);
      return [{ type: "text", text: terminal }];
    }
    if (
      result?.tool_use_id === "toolu_cross_send" ||
      result?.tool_use_id === "toolu_cross_reply"
    ) {
      assert.equal(Boolean(result.is_error), false, JSON.stringify(result));
      return [{ type: "text", text: terminal }];
    }
    const text = blocks(result ? userMessages.at(-2) : userMessages.at(-1))
      .filter(({ type }) => type === "text")
      .map(({ text }) => text)
      .join("\n");
    const peer = /^Claudex thread_chat message ([\da-f-]{36})$/m.exec(text);
    const sending = text.includes("Claude 原生主动发起");
    if (text.includes("Claude 原生读取跨端历史")) {
      if (
        !result &&
        !body.tools?.some(
          ({ name, defer_loading }) => name === readName && !defer_loading,
        )
      )
        return use(
          "ToolSearch",
          { query: "select:" + readName },
          "toolu_load_read",
        );
      return use(readName, { threadId: codexAddress }, "toolu_read_cross");
    }
    if (sending || (peer && text.includes("Codex 跨端请求"))) {
      if (
        !result &&
        !body.tools?.some(
          (tool) => tool.name === chatName && !tool.defer_loading,
        )
      )
        return use(
          "ToolSearch",
          { query: "select:" + chatName },
          sending ? "toolu_load_send" : "toolu_load_reply",
        );
      return use(
        chatName,
        {
          ...(sending
            ? { action: "send", threadId: codexAddress }
            : { action: "reply", replyTo: peer[1] }),
          requestId: sending ? "claude-to-codex" : "claude-reply",
          body: sending ? "Claude 跨端请求" : "Claude 跨端回复",
        },
        sending ? "toolu_cross_send" : "toolu_cross_reply",
      );
    }
    return [{ type: "text", text: terminal }];
  });
  const backend = {
    id: "claude",
    type: "claude",
    executable: process.env.CLAUDE_EXECUTABLE || "claude",
    dataDir: join(root, "claude-native"),
    stateDir: join(root, "claude-state"),
    args: [],
  };
  const call = (method, params) =>
    new Promise((resolve, reject) =>
      claude.receive(
        {
          readyState: 3,
          deliver(message) {
            if (message.error) reject(new Error(message.error.message));
            else resolve(message.result);
          },
        },
        { id: ++sequence, method, params },
      ),
    );
  const binding = manager.bindBackend(
    backend,
    () => claude?.ready && claude.conversationManager,
    undefined,
    undefined,
    (params) => call("thread/turns/list", params),
  );
  claude = createClaudeAdapter({
    ...binding,
    backend,
    config: { defaultCwd: cwd, projectlessRoot: join(root, "workspaces") },
    providers: {
      list: async () => [{ id: "fixture", models: ["fixture-model"] }],
      get: async () => ({
        id: "fixture",
        baseUrl: fixture.url,
        apiKey: "isolated",
        models: ["fixture-model"],
      }),
    },
    send: (client, packet) => client.deliver(packet),
    broadcast(packet) {
      events.push(packet);
      manager.wake();
    },
  });
  try {
    await claude.connect();
    assert.equal(claude.ready, true);
    const { thread: target } = await call("thread/start", {
      cwd,
      model: "fixture-model",
      providerId: "fixture",
    });
    const { thread: codex } = await webCall("thread/start", { cwd });
    const codexSeed = await webCall("turn/start", {
      threadId: codex.id,
      input: [{ type: "text", text: "Codex 种子" }],
    });
    await complete(codexSeed.turn.id);
    const start = async (text) => {
      const { turn } = await call("turn/start", {
        threadId: target.id,
        input: [{ type: "text", text }],
      });
      await until(
        () =>
          events.find(
            (message) =>
              message.method === "turn/completed" &&
              message.params.turn.id === turn.id,
          ),
        "Claude 种子轮次结束",
      );
    };
    await start("Claude 种子");
    const catalogue = await tool(codex.id, "list_active_threads", {
      scope: "global",
    });
    const targetAddress = (await manager.resolve("backend:claude:" + target.id))
      .threadId;
    assert(
      !catalogue.threads.some(({ threadId }) => threadId === targetAddress),
    );
    assert.deepEqual(claude.state().params.activeTurns, {});
    const seed = await readCodex(codex.id, { threadId: targetAddress });
    assert.match(JSON.stringify(seed.turns), /Claude 种子/);
    assert.equal(seed.threadId, targetAddress);
    const requested = await nativeSend(codex.id, {
      action: "send",
      threadId: targetAddress,
      requestId: "codex-to-claude",
      body: "Codex 跨端请求",
      expectReply: true,
    });
    const received = await until(async () => {
      const status = await codexStatus(codex.id, requested.messageId);
      return status.replies.find((entry) => entry.status === "delivered");
    }, "Claude 原生 MCP 回复送达 Codex");
    assert.equal(received.body, "Claude 跨端回复");
    await modelSaw(received.messageId, peerInput);
    await complete(received.receipt.evidence.turnId);
    codexAddress = (await manager.resolve(codex.id)).threadId;
    const idle = await binding.callConversationTool(
      { threadId: target.id },
      "list_active_threads",
      { scope: "global" },
    );
    assert(!idle.threads.some(({ threadId }) => threadId === codexAddress));
    await start("Claude 原生主动发起");
    const reverse = await until(
      async () =>
        (
          await tool(codex.id, "thread_chat", { action: "inbox" })
        ).messages.find(
          ({ body, status }) =>
            body === "Claude 跨端请求" && status === "delivered",
        ),
      "Codex 空闲原生会话收到 Claude 请求",
    );
    await modelSaw(reverse.messageId, peerInput);
    const reply = await tool(codex.id, "thread_chat", {
      action: "reply",
      replyTo: reverse.messageId,
      requestId: "codex-reply",
      body: "Codex 跨端回复",
    });
    await until(
      () =>
        events.find(
          ({ method, params }) =>
            method === "item/completed" &&
            params.item?.messageId === reply.messageId,
        ),
      "Claude 来信实时通知",
    );
    const result = await call("thread/turns/list", {
      threadId: target.id,
      limit: 20,
    });
    const item = result.data
      .flatMap(({ items }) => items)
      .find((candidate) => candidate.messageId === reply.messageId);
    assert.equal(item?.from.conversationId, codexAddress);
    assert.equal(item.replyTo, reverse.messageId);
    await until(
      () =>
        events.find(
          ({ method, params }) =>
            method === "turn/completed" && params.turn.id === reply.messageId,
        ),
      "Claude 回复轮次完成",
    );
    await start("Claude 原生读取跨端历史");
    assert.equal(nativeRead?.threadId, codexAddress);
    assert.match(JSON.stringify(nativeRead.turns), /Codex 种子/);
    const { data } = await call("mcpServerStatus/list", {
      threadId: target.id,
    });
    const registered = data.filter(
      ({ name }) => name === "claudex_conversation",
    );
    assert.equal(registered.length, 1);
    for (const name of [readName, listName, chatName])
      assert(registered[0].tools[name.split("__").at(-1)], name);
    console.log(
      "PASS Codex / Claude 原生 MCP 双向发送与回复，空闲会话缺席发现，直接投递唤醒，无浏览器。只读跨端历史、Claude 实时与历史来源、工具唯一。",
    );
    await verifyImportedClaudePeer({
      backend,
      root,
      cwd,
      fixture,
      codexId: codex.id,
      manager,
      call,
      tool,
      readCodex,
      codexStatus,
      until,
      events,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        activity: claude.state().params.activeTurns,
        modelInput: fixture.requests.slice(-6).map((request) => {
          const latest = request.messages?.at(-1)?.content;
          return {
            latest: JSON.stringify(latest)?.slice(0, 1600),
            tools: request.tools
              ?.filter(({ name }) => name.includes("claudex"))
              ?.map(({ name }) => name),
          };
        }),
        turns: events
          .filter(({ method }) => method === "turn/completed")
          .map(({ params: { turn } }) => ({
            status: turn.status,
            error: turn.error,
          })),
      }),
    );
    throw error;
  } finally {
    claude.close();
    await fixture.close();
  }
}
