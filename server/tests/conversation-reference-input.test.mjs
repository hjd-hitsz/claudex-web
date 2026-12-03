import test from "node:test";
import assert from "node:assert/strict";
import {
  formatReferenceContext,
  formatReferenceInstructions,
  readReferenceContext,
} from "../../shared/conversation-reference-context.mjs";
import { readPromptSections } from "../src/prompts.mjs";
import { applyReferenceInput } from "../src/conversation-manager/reference-input.mjs";
import { listReferenceThreads } from "../src/conversation-manager/catalog.mjs";
import { createConversationDirectory } from "../src/conversation-manager/directory.mjs";

const address = "conversation:" + "d".repeat(32) + ":b2xk";
const legacy = "backend:claude:old";
const mention = (id) => ({
  type: "mention",
  path: "thread://" + id,
  name: "设计",
});
const part = (text) => ({ type: "text", text });
const user = (text) => ({ type: "userMessage", content: [part(text)] });
const assistant = (text) => ({ type: "agentMessage", text });

test("所有接收端收到同一份只读两页快照，旧地址合并并保留正文顺序", async () => {
  const calls = [];
  const service = {
    resolve: async () => ({ threadId: address }),
    readHistory: async (params) => {
      calls.push(params);
      return params.cursor
        ? {
            nextCursor: "more",
            turns: [{ items: [user("早期问题"), assistant("早期答案")] }],
          }
        : {
            nextCursor: "older",
            turns: [
              {
                items: [
                  { type: "reasoning", text: "隐藏思考" },
                  { type: "functionCallOutput", output: "原始函数输出" },
                  { type: "mcpToolCall", result: "原始 MCP 输出" },
                  { type: "peerMessage", body: "来信正文", output: "原始信封" },
                  {
                    type: "userMessage",
                    content: [
                      part("近期问题"),
                      part(
                        formatReferenceContext(
                          [
                            {
                              threadId: address,
                              name: "旧",
                              aliases: [],
                              body: "递归快照",
                              truncated: false,
                            },
                          ],
                          "旧指引",
                        ),
                      ),
                      {
                        type: "image",
                        url: "data:image/png;base64,ignore-image",
                      },
                    ],
                  },
                  assistant("近期答案"),
                ],
              },
            ],
          };
    },
  };
  const request = "请检查 [设计](<thread://" + address + ">)";
  let contextText;
  for (const backend of ["codex", "claude", "agy"]) {
    for (const method of ["turn/start", "turn/steer"]) {
      const result = await applyReferenceInput(service, backend, method, {
        input: [
          part(request),
          mention(legacy),
          mention(address),
          mention(address),
        ],
      });
      assert.equal(result.input[0].text, request);
      assert.equal(
        result.input.filter(({ text }) => readReferenceContext(text)).length,
        1,
      );
      const { text } = result.input.at(-1);
      contextText ??= text;
      assert.equal(text, contextText);
      assert.match(text, /read_thread.*nextCursor/);
      assert.deepEqual(readReferenceContext(text), [
        {
          threadId: address,
          name: "设计",
          aliases: [legacy],
          truncated: true,
          body: "用户：早期问题\n\n助手：早期答案\n\n来信：来信正文\n\n用户：近期问题\n\n助手：近期答案",
        },
      ]);
      assert(
        !/隐藏思考|原始函数输出|原始 MCP 输出|原始信封|递归快照|ignore-image/.test(
          text,
        ),
      );
    }
  }
  assert.deepEqual(
    calls,
    Array.from({ length: 6 }, () => [
      { threadId: address, cursor: undefined, turnLimit: 5 },
      { threadId: address, cursor: "older", turnLimit: 5 },
    ]).flat(),
  );
});

test("序列化快照不超过 32 KiB，保留最近正文并标出截断", async () => {
  const second = address.replace("b2xk", "c2Vjb25k");
  const result = await applyReferenceInput(
    {
      resolve: async (threadId) => ({ threadId }),
      readHistory: async ({ threadId }) => ({
        turns: [
          {
            items: [
              user("较早内容"),
              assistant(
                '🀄"\n'.repeat(20000) +
                  (threadId === second ? "第二条尾部" : "第一条尾部"),
              ),
            ],
          },
        ],
        nextCursor: null,
      }),
    },
    "claude",
    "turn/start",
    { input: [mention(address), mention(second)] },
  );
  assert.equal(result.input.length, 1);
  assert(Buffer.byteLength(result.input[0].text) <= 32 * 1024);
  const [first, last] = readReferenceContext(result.input[0].text);
  assert(first.body.endsWith("第一条尾部") && last.body.endsWith("第二条尾部"));
  assert(first.truncated && last.truncated);
  assert(!first.body.includes("较早内容"));
  assert(!first.body.includes("\ufffd"));
});

test("旧读取提示被服务端快照替换，授权或历史读取失败保留具体引用和原因", async () => {
  const legacyHint = formatReferenceInstructions(
    [{ threadId: legacy, name: "设计" }],
    readPromptSections("references/message-context.md")("legacyReadThread"),
  );
  const params = { input: [part("正文"), mention(legacy), part(legacyHint)] };
  const service = {
    resolve: async () => ({ threadId: address }),
    readHistory: async () => ({ turns: [], nextCursor: null }),
  };
  const result = await applyReferenceInput(
    service,
    "agy",
    "turn/start",
    params,
  );
  assert.equal(result.input.length, 2);
  assert.equal(result.input[0].text, "正文");
  for (const [method, text] of [
    ["resolve", "目标会话不可读取"],
    ["readHistory", "原生历史分页失败"],
  ]) {
    await assert.rejects(
      applyReferenceInput(
        {
          ...service,
          [method]: async () => {
            throw new Error(text);
          },
        },
        "claude",
        "turn/start",
        params,
      ),
      { message: "会话引用「设计」读取失败：" + text },
    );
    assert.equal(params.input.length, 3);
  }
});

test("归档会话不进入引用目录，包括后端误返回的归档记录", async () => {
  const runtimeId = "d".repeat(32);
  const backend = { id: "codex", enabled: true };
  const instance = { backend, adapter: { ready: true } };
  const directory = createConversationDirectory(
    new Map([[runtimeId, { backendId: backend.id, enabled: true }]]),
  );
  const requests = [];
  const result = await listReferenceThreads(
    { query: "设计" },
    {
      instances: new Map([[backend.id, instance]]),
      conversations: {
        ...directory,
        listActivity: async () => ({ complete: true, activities: [] }),
      },
      call: async (entry, method, params) => {
        assert.equal(entry, instance);
        requests.push({ method, params });
        return {
          data: [
            { id: "live", name: "设计" },
            { id: "archived", name: "设计", archived: true },
            {
              id: "path-only",
              name: "设计",
              path: "/archive/archived_sessions/old.jsonl",
            },
          ],
        };
      },
    },
  );
  assert.deepEqual(requests, [
    {
      method: "thread/list",
      params: { limit: 25, archived: false, searchTerm: "设计" },
    },
  ]);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.data.map(({ id }) => id),
    ["live"],
  );
});

test("旧归档引用在发送和补充时给出具体原因，保留输入且不读取快照", async () => {
  const params = { input: [part("正文"), mention(legacy)] };
  const service = {
    resolve: async () => ({ threadId: address, archived: true }),
    readHistory: () => assert.fail("归档引用不应读取快照"),
  };
  for (const backend of ["codex", "claude", "agy"])
    for (const method of ["turn/start", "turn/steer"])
      await assert.rejects(
        applyReferenceInput(service, backend, method, params),
        {
          message: "会话引用「设计」读取失败：目标会话已归档，无法引用",
        },
      );
  assert.deepEqual(params.input, [part("正文"), mention(legacy)]);
});

test("长会话引用在读取失败时保留完整名称，模型上下文仍受字节预算约束", async () => {
  const name = "引用开头" + "长名称".repeat(150) + "引用末尾";
  const params = { input: [{ ...mention(legacy), name }] };
  const service = {
    resolve: async () => ({ threadId: address }),
    readHistory: async () => {
      throw new Error("历史暂不可用");
    },
  };
  await assert.rejects(
    applyReferenceInput(service, "claude", "turn/start", params),
    {
      message: `会话引用「${name}」读取失败：历史暂不可用`,
    },
  );
  const loaded = await applyReferenceInput(
    {
      ...service,
      readHistory: async () => ({ turns: [] }),
    },
    "claude",
    "turn/start",
    params,
  );
  const [context] = loaded.input;
  assert.equal(readReferenceContext(context.text)[0].name, name.slice(0, 256));
  assert(Buffer.byteLength(context.text) <= 32768);
});
