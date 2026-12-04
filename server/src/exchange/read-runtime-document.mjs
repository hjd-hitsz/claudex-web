import { readExecutionDocument } from "../../../packages/background-terminal/delegation-documents.mjs";
import { decodeRuntimeDocument } from "./runtime-codec.mjs";
const decoded = new WeakMap();

export async function readRuntimeDocument(path, ledgerPath) {
  const snapshot = await readExecutionDocument(ledgerPath, path);
  if (!snapshot) return null;
  if (!decoded.has(snapshot))
    decoded.set(snapshot, {
      revision: snapshot.revision,
      value: decodeRuntimeDocument(snapshot.data),
    });
  return decoded.get(snapshot);
}
