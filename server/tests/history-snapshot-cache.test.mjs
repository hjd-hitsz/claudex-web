import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readExecutionDocument } from "../../packages/background-terminal/delegation-documents.mjs";
import { documentOperations } from "../src/exchange/documents.mjs";
import { createHistoryPages } from "../src/backends/history-pages.mjs";
import { page } from "../src/backends/claude/history.mjs";

function database(path) {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE runtime_documents (key TEXT PRIMARY KEY, revision INTEGER, record TEXT)",
  );
  db.prepare("INSERT INTO runtime_documents VALUES (?,1,?)").run(
    "/fixture",
    JSON.stringify({ tasks: { first: { status: "running" } } }),
  );
  return db;
}
test("文档快照按数据库身份、文档键及 revision 复用，替换数据库和删除后失效", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "document-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "ledger.sqlite");
  let db = database(path);
  const first = await readExecutionDocument(path, "/fixture");
  assert.equal(await readExecutionDocument(path, "/fixture"), first);
  db.prepare("UPDATE runtime_documents SET revision=2,record=?").run(
    JSON.stringify({ tasks: { second: {} } }),
  );
  const next = await readExecutionDocument(path, "/fixture");
  assert.notEqual(next, first);
  assert.ok(next.data.tasks.second);
  assert.equal(await readExecutionDocument(path, "/other"), null);
  db.close();
  await rename(path, path + ".old");
  db = database(path);
  assert.notEqual(await readExecutionDocument(path, "/fixture"), first);
  db.exec("DELETE FROM runtime_documents");
  assert.equal(await readExecutionDocument(path, "/fixture"), null);
  db.close();
});
test("可修改的文档读取保持独立，快照读取复用解析且跟随事务回退", () => {
  const db = database(":memory:");
  try {
    const store = documentOperations(db, (fn) => fn());
    const first = store.readDocument("/fixture");
    first.value.tasks.first.status = "changed";
    assert.equal(
      store.readDocument("/fixture").value.tasks.first.status,
      "running",
    );
    const a = store.readDocument("/fixture", { copy: false });
    assert.equal(
      store.readDocument("/fixture", { copy: false }).value,
      a.value,
    );
    db.exec("BEGIN");
    store.writeDocument("/fixture", 1, { tasks: {} });
    assert.equal(store.readDocument("/fixture").revision, 2);
    db.exec("ROLLBACK");
    assert.deepEqual(store.readDocument("/fixture"), {
      revision: 1,
      value: { tasks: { first: { status: "running" } } },
    });
  } finally {
    db.close();
  }
});
test("未加载的轮次不传正文，正文分页仍保留同一快照的完整 items", async (t) => {
  const turns = [
    {
      id: "turn",
      status: "completed",
      items: [{ id: "body", text: "x".repeat(1000000) }],
    },
  ];
  const history = createHistoryPages(async () => turns, page);
  t.after(history.close);
  const metadata = await history.read("thread/turns/list", {
    threadId: "fixture",
    itemsView: "notLoaded",
  });
  assert.deepEqual(metadata.data[0].items, []);
  assert.equal(metadata.data[0].itemsView, "notLoaded");
  assert.ok(JSON.stringify(metadata).length < 200);
  const full = await history.read("thread/turns/list", {
    threadId: "fixture",
    itemsView: "full",
  });
  assert.equal(full.data[0].items[0].text.length, 1000000);
  assert.equal(turns[0].items[0].text.length, 1000000);
});

test("日志增量携带文件身份，追加续读且同长度改写和替换重建", async (t) => {
  const { readTaskLog } =
    await import("../../packages/background-terminal/log.mjs");
  const { writeFile, appendFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "log-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "task.log");
  await writeFile(path, "first\n");
  const first = await readTaskLog(path, undefined, 8192, {});
  await appendFile(path, "last\n");
  const next = await readTaskLog(path, first.nextOffset, 8192, {
    identity: first.logIdentity,
    revision: first.logRevision,
  });
  assert.equal(next.output, "last\n");
  assert.equal(next.reset, false);
  await writeFile(path, "other\ntext\n");
  const edited = await readTaskLog(path, next.nextOffset, 8192, {
    identity: next.logIdentity,
    revision: next.logRevision,
  });
  assert.equal(edited.reset, true);
  assert.equal(edited.output, "other\ntext\n");
});
