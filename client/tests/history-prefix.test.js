import test from "node:test";
import assert from "node:assert/strict";
import {
  matchHistoryPrefix,
  settledHistoryLength,
} from "../src/domain/history-prefix.js";

const items = Array.from({ length: 30 }, (_, index) => ({
  id: "item-" + index,
  turnId: "turn-" + Math.floor(index / 2),
  type: "agentMessage",
  text: "answer " + index,
}));
const page = (ordered, size = 12) => ({
  data: ordered
    .toReversed()
    .slice(0, size)
    .map(({ turnId, ...item }) => ({ item, turnId })),
  nextCursor: ordered.length > size ? "older" : null,
});

test("前缀匹配校验完整重叠的顺序与正文，返回升序尾部", () => {
  const saved = items.slice(0, -4);
  assert.deepEqual(matchHistoryPrefix(saved, page(saved)), []);
  assert.deepEqual(matchHistoryPrefix(saved, page(items)), items.slice(-4));
  assert.deepEqual(
    matchHistoryPrefix(items.slice(0, 2), page(items.slice(0, 6))),
    items.slice(2, 6),
  );
  const unchanged = { ...items[27], fields: { z: 1, a: "abc" } };
  const sortedKeys = { ...unchanged, fields: { a: "abc", z: 1 } };
  const withFields = items.slice();
  withFields[27] = unchanged;
  const remapped = items.slice();
  remapped[27] = sortedKeys;
  assert.deepEqual(matchHistoryPrefix(withFields, page(remapped)), []);
});

test("边界正文变化、删除、次序变化、压缩和重叠不足时回退全量", () => {
  const changedBody = items.slice();
  changedBody[27] = { ...changedBody[27], text: "edited" };
  const compacted = [
    ...items,
    { ...items.at(-1), id: "compact", type: "contextCompaction" },
  ];
  const reordered = items.toSpliced(25, 2, items[26], items[25]);
  for (const actual of [
    changedBody,
    items.slice(0, -1),
    items.toSpliced(24, 1),
    reordered,
    compacted,
  ])
    assert.equal(matchHistoryPrefix(items, page(actual)), undefined);
  assert.equal(matchHistoryPrefix(items, page(items, 2)), undefined);
  assert.equal(
    matchHistoryPrefix(items.slice(0, 9), page(items.slice(1, 9))),
    undefined,
  );
});

test("持久清单截止于未完成轮次的开头", () => {
  const live = items.with(29, { ...items[29], streaming: true });
  assert.equal(settledHistoryLength(items), items.length);
  assert.equal(settledHistoryLength(live), 28);
  assert.equal(
    settledHistoryLength(items, { "turn-12": { status: "interrupted" } }),
    24,
  );
  assert.equal(
    settledHistoryLength(items, { "turn-12": { status: "failed" } }),
    24,
  );
});
