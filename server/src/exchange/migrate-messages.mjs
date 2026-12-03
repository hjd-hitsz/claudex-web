import { access } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openExchangeShadow, sourceIdentity } from "./store.mjs";
import { importConversationLedger } from "./import-legacy.mjs";

export async function migrateMessages(directory, ledger) {
  const path = join(directory, "messages.sqlite");
  if (
    !(await access(path).then(
      () => true,
      (error) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      },
    ))
  )
    return null;
  const shadow = await openExchangeShadow(
    join(directory, "exchange-shadow.sqlite"),
  );
  try {
    await importConversationLedger(shadow, path);
  } finally {
    shadow.close();
  }
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec("BEGIN");
    const rows = source
      .prepare("SELECT * FROM messages ORDER BY sequence")
      .all();
    const gatewayKey = source
      .prepare(
        "SELECT value FROM conversation_settings WHERE name='gateway_key'",
      )
      .get()?.value;
    ledger.importMessages(rows, sourceIdentity("conversation_sqlite", path));
    source.exec("COMMIT");
    return gatewayKey;
  } finally {
    source.close();
  }
}
