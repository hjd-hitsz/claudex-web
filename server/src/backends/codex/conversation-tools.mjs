import { conversationServerName } from "../../conversation-manager/names.mjs";
export { conversationServerName as codexConversationMcpName } from "../../conversation-manager/names.mjs";
import { fileURLToPath } from "node:url";
import {
  delegationStepToolName,
  codexAskToolName,
  legacyDelegationToolName,
} from "../../conversation-manager/tools.mjs";
import { threadMethods } from "./methods.mjs";

export function codexConversationToolParams(
  method,
  params,
  endpoint,
  secretary = false,
) {
  if (!endpoint || !threadMethods.has(method)) return params;
  return {
    ...params,
    config: {
      ...params.config,
      [`mcp_servers.${conversationServerName}`]: {
        command: process.execPath,
        args: [
          fileURLToPath(new URL("./conversation-mcp.mjs", import.meta.url)),
        ],
        env: { CLAUDEX_CONVERSATION_ENDPOINT: JSON.stringify(endpoint) },
        enabled: true,
        disabled_tools: secretary
          ? []
          : [codexAskToolName, legacyDelegationToolName],
        // The bridge validates the native caller and task ownership.
        tools: {
          [codexAskToolName]: { approval_mode: "approve" },
          [delegationStepToolName]: { approval_mode: "approve" },
        },
        startup_timeout_sec: 15,
      },
    },
  };
}
