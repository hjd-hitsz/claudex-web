import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { digest } from "../../updates/identity.mjs";
import { writePrivateFile } from "../../private-file.mjs";

const pathFor = (backend) => join(backend.stateDir, "native-metadata.json");
const scope = (backend) =>
  digest([backend.id, backend.stateDir, process.env.HOME, backend.proxy]);
export async function nativeBinaryIdentity(executable) {
  const path = await realpath(executable);
  return {
    path,
    hash: createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  };
}

// Protocol and catalogue observations belong to the native binary and profile.
// Reusing them during a control-service handoff requires no authentication read.
export async function readNativeMetadata(backend, executable) {
  const text = await readFile(pathFor(backend), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!text) return null;
  try {
    const record = JSON.parse(text);
    if (
      record.schema !== 1 ||
      record.integrity !== digest(record.payload) ||
      record.payload.scope !== scope(backend) ||
      digest(record.payload.binary) !==
        digest(await nativeBinaryIdentity(executable)) ||
      record.payload.initialize?.protocolVersion !== 1 ||
      !Array.isArray(record.payload.catalogue?.models)
    )
      return null;
    return record.payload;
  } catch {
    return null;
  }
}

export async function saveNativeMetadata(
  backend,
  executable,
  initialize,
  catalogue,
  observedBinary,
) {
  const binary = await nativeBinaryIdentity(executable);
  if (observedBinary && digest(binary) !== digest(observedBinary))
    throw new Error("原生二进制在元数据观测期间变化");
  const payload = {
    scope: scope(backend),
    binary,
    initialize,
    catalogue,
    observedAt: Date.now(),
  };
  await writePrivateFile(
    pathFor(backend),
    JSON.stringify({ schema: 1, payload, integrity: digest(payload) }),
  );
}
