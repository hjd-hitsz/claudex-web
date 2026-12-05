import test from "node:test";
import assert from "node:assert/strict";
import { referenceThreads } from "../src/domain/composer-references.js";

test("会话引用跨后端搜索并排除当前会话", () => {
  const threads = [
    { id: "one", name: "方案" },
    { id: "two", name: "方案二" },
    { id: "backend:claude:three", name: "方案" },
  ];
  assert.deepEqual(
    referenceThreads(threads, "one", "方案").map((t) => t.id),
    ["two", "backend:claude:three"],
  );
  assert.deepEqual(
    referenceThreads(threads, null, "方案").map((t) => t.id),
    ["one", "two", "backend:claude:three"],
  );
});

test("会话引用按项目名和完整目录匹配，保留标题与 ID 命中并排除当前会话", () => {
  const threads = [
    { id: "current", name: "当前会话", cwd: "/demo/marsupial" },
    { id: "planner", title: "RRT 碰撞检测", cwd: "/demo/marsupial" },
    {
      id: "backend:claude:shape",
      threadId: "native-shape",
      name: "车体形状",
      cwd: "/demo/marsupial",
    },
    { id: "notes", name: "marsupial 工作日志", cwd: "/demo/notes" },
    { id: "legacy", preview: "旧会话摘要" },
    { id: "empty" },
  ];
  const match = (query) =>
    referenceThreads(threads, "current", query).map(({ id }) => id);
  assert.deepEqual(match("MARSUPIAL"), [
    "planner",
    "backend:claude:shape",
    "notes",
  ]);
  assert.deepEqual(match("/demo/marsupial"), [
    "planner",
    "backend:claude:shape",
  ]);
  assert.deepEqual(match("碰撞检测"), ["planner"]);
  assert.deepEqual(match("车体形状"), ["backend:claude:shape"]);
  assert.deepEqual(match("native-shape"), ["backend:claude:shape"]);
  assert.deepEqual(match("旧会话摘要"), ["legacy"]);
  assert.deepEqual(match("legacy"), ["legacy"]);
  assert.deepEqual(match("不存在的会话"), []);
  assert.deepEqual(match("undefined"), []);
  assert.equal(match("").length, 5);
});
