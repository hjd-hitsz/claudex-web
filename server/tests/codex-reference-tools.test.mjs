import test from "node:test";
import assert from "node:assert/strict";
import { referenceToolParams } from "../src/backends/codex/reference-tools.mjs";
import { readConversation } from "../src/conversation-manager/read-thread.mjs";
import { createConversationDirectory } from "../src/conversation-manager/directory.mjs";

test("Codex 引用保留旧 MCP 名称并使用认证网关", () => {
  const params = { cwd: "/workspace", config: { model: "custom" } };
  const endpoint = {
    socketPath: "/test.sock",
    runtimeId: "test",
    token: "fixture",
  };
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const result = referenceToolParams(method, params, endpoint);
    const mcp = result.config["mcp_servers.claudex_references"];
    assert.equal(result.config.model, "custom");
    assert.equal(
      mcp.env.CLAUDEX_CONVERSATION_ENDPOINT,
      JSON.stringify(endpoint),
    );
    assert(mcp.args[0].endsWith("/reference-mcp.mjs"));
  }
  assert.equal(referenceToolParams("thread/read", params, endpoint), params);
});

test("跨运行时只读历史、原生 ID 兼容与游标隔离", async () => {
  const codes = { codex: "a".repeat(32), claude: "b".repeat(32) };
  const calls = [];
  const backends = new Map(
    Object.entries(codes).map(([backendId, runtimeId]) => [
      runtimeId,
      {
        backendId,
        enabled: true,
        getAdapter: () => adapter,
      },
    ]),
  );
  const adapter = {
    readThread: async (threadId) => ({
      threadId,
      title: "参考会话",
      cwd: "/workspace",
    }),
    readHistory: async (params) => {
      calls.push(params);
      return {
        data: [
          {
            id: "new",
            items: [
              { type: "reasoning", text: "内部推理" },
              { type: "mcpToolCall", result: "私有工具结果" },
              { type: "functionCallOutput", output: "原始函数结果" },
              { type: "agentMessage", text: "答案" },
              { type: "peerMessage", body: "来信", output: "原始信封" },
            ],
          },
          {
            id: "old",
            items: [
              {
                type: "userMessage",
                content: [{ type: "text", text: "问题" }],
              },
            ],
          },
        ],
        nextCursor: params.cursor ? null : "native-older",
      };
    },
  };
  const directory = createConversationDirectory(backends);
  const actor = { runtimeId: codes.codex };
  const key = Buffer.from("isolated-fixture");
  const page = await readConversation(
    directory,
    actor,
    { threadId: "backend:claude:same" },
    key,
  );
  assert.match(page.threadId, new RegExp(codes.claude));
  assert.deepEqual(
    page.turns.map(({ id }) => id),
    ["old", "new"],
  );
  assert.deepEqual(
    page.turns.flatMap(({ items }) => items),
    [
      { type: "userMessage", content: [{ type: "text", text: "问题" }] },
      { type: "agentMessage", text: "答案" },
      {
        type: "peerMessage",
        body: "来信",
        from: undefined,
        messageId: undefined,
        replyTo: undefined,
      },
    ],
  );
  assert(
    !/内部推理|私有工具结果|原始函数结果|原始信封/.test(JSON.stringify(page)),
  );
  for (const args of [
    { threadId: "same", cursor: page.nextCursor },
    { threadId: page.threadId, cursor: page.nextCursor, turnLimit: 11 },
  ])
    await assert.rejects(readConversation(directory, actor, args, key), /游标/);
  await readConversation(
    directory,
    actor,
    { threadId: page.threadId, cursor: page.nextCursor },
    key,
  );
  assert.equal(calls[1].cursor, "native-older");
});
