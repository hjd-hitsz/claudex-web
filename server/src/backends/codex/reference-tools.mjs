import { fileURLToPath } from "node:url";
import { threadMethods } from "./methods.mjs";

export function referenceToolParams(method, params, endpoint) {
  if (!endpoint || !threadMethods.has(method)) return params;
  return {
    ...params,
    config: {
      ...params.config,
      "mcp_servers.claudex_references": {
        command: process.execPath,
        args: [fileURLToPath(new URL("./reference-mcp.mjs", import.meta.url))],
        env: { CLAUDEX_CONVERSATION_ENDPOINT: JSON.stringify(endpoint) },
        enabled: true,
        startup_timeout_sec: 15,
      },
    },
  };
}
