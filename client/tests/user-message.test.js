import { formatReferenceContext } from "../../shared/conversation-reference-context.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationMessage } from "../src/domain/annotations.js";
import {
  fileReferenceInput,
  parseUserMessage,
  userMessageText,
} from "../src/domain/user-message.js";

test("目录引用与批注从传输正文恢复为独立数据", () => {
  const file = {
    name: "global_planner",
    path: "/fixture/global_planner",
    directory: true,
  };
  const annotations = [
    { text: "原文", annotation: "请补充", source: { messageId: "reply" } },
  ];
  const input = [
    {
      type: "text",
      text: annotationMessage(annotations, "检查 @global_planner 的约束。"),
    },
    fileReferenceInput(file),
    { type: "localImage", path: "/fixture/image.png" },
  ];
  assert.deepEqual(parseUserMessage(input), {
    text: "检查 @global_planner 的约束。",
    annotations,
    references: [file],
    attachments: [input[2]],
  });
  assert.equal(
    userMessageText(input),
    "检查 @global_planner 的约束。\n注释 1：请补充",
  );
  assert.equal(userMessageText([fileReferenceInput(file)]), "@global_planner");
});

test("合并历史正文与桌面端文件封装保留实际请求", () => {
  const file = {
    name: "planner.js",
    path: "/fixture/planner.js",
    directory: false,
  };
  const request = "检查 @planner.js";
  for (const text of [
    request + "\n" + fileReferenceInput(file).text,
    "\n# Files mentioned by the user:\n\n## planner.js: /fixture/planner.js\n\n## My request for Codex:\n" +
      request,
  ]) {
    assert.deepEqual(parseUserMessage([{ type: "text", text }]), {
      text: request,
      annotations: [],
      references: [file],
      attachments: [],
    });
  }
});

test("普通路径、协议示例和损坏封装保留可读正文", () => {
  for (const text of [
    "请读取 /fixture/planner.js。",
    "解释这段示例：\n引用本机文件：/fixture/planner.js\n请根据任务按需读取。\n示例结束。",
    "# Files mentioned by the user:\ninvalid\n\n## My request:\n保留内容",
    "# Response annotations:\n<response-annotations>broken</response-annotations>",
  ])
    assert.equal(parseUserMessage([{ type: "text", text }]).text, text);
});

test("快照和旧地址别名留在模型输入中，回显只保留用户自己的引用", () => {
  const link = "[方案](<thread://backend:claude:old>)";
  const text = formatReferenceContext(
    [
      {
        threadId: "conversation:" + "b".repeat(32) + ":b2xk",
        name: "方案",
        aliases: ["backend:claude:old"],
        body: "用户：旧问题，另见 [其他对话](<thread://nested>)",
        truncated: false,
      },
    ],
    "使用 read_thread 翻页",
  );
  assert.equal(
    parseUserMessage([
      { type: "text", text: link },
      { type: "text", text },
    ]).text,
    link,
  );
  assert.equal(parseUserMessage([{ type: "text", text }]).text, text);
});
