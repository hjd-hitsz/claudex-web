import { createHash } from "node:crypto";

// Length-independent tuples keep native IDs and request keys scoped to a runtime.
export function factId(kind, ...parts) {
  if (parts.some((part) => typeof part !== "string" || !part.trim()))
    throw new Error(`Invalid ${kind} identity`);
  return `${kind}:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

export const bindingId = (runtimeId, threadId) =>
  factId("binding", runtimeId, threadId);
export const generationId = (runtimeId, key) =>
  factId("generation", runtimeId, key);
