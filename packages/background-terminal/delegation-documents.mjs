import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const snapshots = new Map();

export async function readExecutionDocument(ledgerPath, path) {
  if (!ledgerPath) return null;
  let identity;
  try {
    const info = await stat(ledgerPath, { bigint: true });
    identity = `${resolve(ledgerPath)}:${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const db = new DatabaseSync(ledgerPath, { readOnly: true, timeout: 2000 });
  try {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='runtime_documents'")
        .get()
    )
      return null;
    const key = resolve(path);
    // 查询版本时避开大正文；同一读事务将版本与正文绑定到一个 SQLite 快照。
    db.exec("BEGIN");
    const row = db
      .prepare("SELECT revision FROM runtime_documents WHERE key=?")
      .get(key);
    const cacheKey = JSON.stringify([identity, key]);
    if (!row) {
      snapshots.delete(cacheKey);
      return null;
    }
    const saved = snapshots.get(cacheKey);
    if (saved?.revision === row.revision) return saved;
    const { record } = db
      .prepare("SELECT record FROM runtime_documents WHERE key=?")
      .get(key);
    const snapshot = { revision: row.revision, data: JSON.parse(record) };
    snapshots.delete(cacheKey);
    snapshots.set(cacheKey, snapshot);
    if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
    return snapshot;
  } finally {
    db.close();
  }
}
