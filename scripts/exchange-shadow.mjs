import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { openExchangeShadow } from "../server/src/exchange/store.mjs";
import {
  importConversationLedger,
  importDelegationLedger,
} from "../server/src/exchange/import-legacy.mjs";

// Explicit manifests keep legacy ownership and source paths reviewable.
const [manifestPath] = process.argv.slice(2);
if (!manifestPath)
  throw new Error("Usage: node scripts/exchange-shadow.mjs <manifest.json>");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const output = resolve(manifest.output);
for (const source of manifest.sources) {
  const input = await realpath(source.path);
  const existing = await realpath(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return output;
  });
  if (input === existing)
    throw new Error("Shadow output must be separate from all source ledgers");
}
const store = await openExchangeShadow(output);
try {
  const results = [];
  for (const source of manifest.sources) {
    results.push({
      format: source.format,
      ...(await (source.format === "conversation_sqlite"
        ? importConversationLedger(store, source.path)
        : importDelegationLedger(store, source.path, source))),
    });
  }
  console.log(
    JSON.stringify(
      {
        results,
        counts: Object.fromEntries(
          Object.entries(store.snapshot()).map(([key, value]) => [
            key,
            value.length,
          ]),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  store.close();
}
