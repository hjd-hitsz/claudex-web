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
