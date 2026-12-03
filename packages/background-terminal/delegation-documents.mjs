import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export async function readExecutionDocument(ledgerPath, path) {
  if (!ledgerPath) return null;
  try {
    await access(ledgerPath);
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
    const row = db
      .prepare("SELECT revision,record FROM runtime_documents WHERE key=?")
      .get(resolve(path));
    return row && { revision: row.revision, data: JSON.parse(row.record) };
  } finally {
    db.close();
  }
}
