import { createHash } from "node:crypto";

export function runtimeIdentity(backend) {
  return createHash("sha256")
    .update(
      JSON.stringify([backend.id, backend.type, backend.url, backend.dataDir]),
    )
    .digest("hex")
    .slice(0, 32);
}

export function externalId({ runtimeId, threadId }) {
  return `conversation:${runtimeId}:${Buffer.from(threadId).toString("base64url")}`;
}

export function decodeAddress(value = "") {
  const match = /^conversation:([a-f0-9]{32}):([A-Za-z0-9_-]+)$/.exec(value);
  if (!match) throw new Error("会话标识无效");
  const address = {
    runtimeId: match[1],
    threadId: Buffer.from(match[2], "base64url").toString("utf8"),
  };
  if (!address.threadId || externalId(address) !== value)
    throw new Error("会话标识无效");
  return address;
}

export function sameAddress(left, right) {
  return Boolean(
    left &&
    right &&
    left.runtimeId === right.runtimeId &&
    left.threadId === right.threadId,
  );
}
