import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAcpClient } from "../backends/agy/acp-client.mjs";
import { readNativeMetadata } from "../backends/agy/native-metadata.mjs";
import {
  acpCapabilities,
  requireAcpCapabilities,
} from "../backends/agy/acp-capabilities.mjs";

export async function preflightAgy(backend, executable) {
  const saved = await readNativeMetadata(backend, executable);
  if (saved) {
    requireAcpCapabilities(acpCapabilities(saved.initialize), "loadSession");
    return saved.initialize.agentInfo?.version;
  }
  const cwd = join(backend.stateDir, "update-probe");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const client = createAcpClient({ executable, cwd, proxy: backend.proxy });
  try {
    const result = await client.call("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "Claudex Web update probe", version: "1" },
      clientCapabilities: { session: { compaction: {} } },
    });
    if (result?.protocolVersion !== 1)
      throw new Error("目标 AGY ACP 协议不匹配");
    requireAcpCapabilities(acpCapabilities(result), "loadSession");
    return result.agentInfo?.version;
  } finally {
    client.close();
    await client.exited;
  }
}
