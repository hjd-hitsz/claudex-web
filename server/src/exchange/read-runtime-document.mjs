import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decodeRuntimeDocument } from "./runtime-codec.mjs";

export async function readRuntimeDocument(path, ledgerPath) {
  if (
    !ledgerPath ||
    !(await access(ledgerPath).then(
      () => true,
      (error) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      },
    ))
  )
    return null;
  const db = new DatabaseSync(ledgerPath, { readOnly: true, timeout: 2000 });
  try {
    if (
      !db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='runtime_documents'",
        )
        .get()
    )
      return null;
    const row = db
      .prepare("SELECT revision,record FROM runtime_documents WHERE key=?")
      .get(resolve(path));
    return (
      row && {
        revision: row.revision,
        value: decodeRuntimeDocument(JSON.parse(row.record)),
      }
    );
  } finally {
    db.close();
  }
}
