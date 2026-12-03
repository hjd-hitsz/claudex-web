import { createHash } from "node:crypto";

export function serviceConfigurationDigest(config) {
  const keys = [
    "configDir",
    "legacyConfigDir",
    "upstreamUrl",
    "codexHome",
    "claudeHome",
    "backendsFile",
    "backgroundTaskDir",
    "defaultCwd",
    "projectlessRoot",
  ];
  return createHash("sha256")
    .update(JSON.stringify(keys.map((key) => [key, config[key] ?? null])))
    .digest("hex");
}
