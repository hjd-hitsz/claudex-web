import { conversationServerName } from "./names.mjs";
export { conversationServerName as claudeConversationServerName } from "./names.mjs";
import { readThreadTool } from "./read-thread.mjs";
import { readPromptSections } from "../prompts.mjs";

const descriptions = readPromptSections("conversation/collaboration.md");

const text = { type: "string", minLength: 1 };
const limit = { type: "integer", minimum: 1, maximum: 50 };
const evidenceList = {
  type: "array",
  items: text,
  minItems: 1,
  maxItems: 8,
};

// Deprecated receive-only alias for tool catalogs loaded before ask_* rollout.
// Removal: 14 days after the next release (expected 2026-12-10).
// See docs/future_plan.md#delegate_task-兼容别名移除.
export const legacyDelegationToolName = "delegate_task";
export const codexAskToolName = "ask_claude";
export const claudeAskToolName = "ask_codex";
export const askToolNames = [codexAskToolName, claudeAskToolName];
export const isAskTool = (name) =>
  askToolNames.includes(name) || name === legacyDelegationToolName;
export const claudeDelegationToolName = `mcp__${conversationServerName}__${claudeAskToolName}`;

const workflow = readPromptSections("delegation/workflow.md");

export function validateConversationKeys(args, fields) {
  if (
    Object.keys(args).some(
      (field) => field !== "action" && !fields.includes(field),
    )
  )
    throw new Error("参数与当前会话操作不匹配");
}

export const delegationStepToolName = "read_delegation_step";
export const delegationStepTool = {
  name: delegationStepToolName,
  description: workflow("readStep"),
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["taskId", "stepId"],
    properties: {
      taskId: text,
      stepId: text,
      callId: text,
      filter: text,
      callIds: evidenceList,
      filters: evidenceList,
      answer: { type: "boolean" },
      offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    },
  },
};

export const conversationTools = [
  readThreadTool,
  delegationStepTool,
  {
    name: codexAskToolName,
    description: descriptions("askTask"),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["request", "request_id"],
      properties: {
        request: { ...text, maxLength: 100000 },
        taskSummary: {
          ...text,
          maxLength: 80,
          description: workflow("taskSummary"),
        },
        request_id: { ...text, maxLength: 128 },
        task_id: text,
        scope: { enum: ["research", "implementation"] },
      },
    },
  },
  {
    name: "list_active_threads",
    description: descriptions("listActiveThreads"),
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          enum: ["workspace", "global"],
          description: descriptions("discoveryScope"),
        },
        title: { ...text, description: descriptions("discoveryTitle") },
        cwd: {
          ...text,
          description: descriptions("discoveryCwd"),
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "thread_chat",
    description: descriptions("threadChat"),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          enum: [
            "send",
            "reply",
            "status",
            "inbox",
            "stop_waiting",
            "stop_tracking",
          ],
        },
        expectReply: {
          type: "boolean",
          description: descriptions("expectReply"),
        },
        threadId: {
          ...text,
          description: descriptions("destinationThreadId"),
        },
        replyTo: {
          ...text,
          description: descriptions("replyTo"),
        },
        body: {
          ...text,
          maxLength: 65536,
          description: descriptions("body"),
        },
        requestId: {
          ...text,
          maxLength: 160,
          description: descriptions("requestId"),
        },
        messageId: {
          ...text,
          description: descriptions("messageId"),
        },
        cursor: text,
        limit,
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

export function canonicalAskName(source, name) {
  const canonical = source === "claude" ? claudeAskToolName : codexAskToolName;
  if (name !== canonical && name !== legacyDelegationToolName)
    throw new Error("请求工具与当前发起端不匹配");
  return canonical;
}

export function conversationToolsFor(source) {
  const name = { codex: codexAskToolName, claude: claudeAskToolName }[source];
  if (!name) throw new Error("会话工具发起端无效");
  return conversationTools.map((tool) =>
    tool.name === codexAskToolName ? { ...tool, name } : tool,
  );
}

export const peerConversationTools = conversationTools.filter(({ name }) =>
  ["list_active_threads", "thread_chat", "read_thread"].includes(name),
);

export function conversationArguments(name, args = {}) {
  const tool = conversationTools.find(
    (entry) => entry.name === (isAskTool(name) ? codexAskToolName : name),
  );
  if (!tool) throw new Error("未知会话工具");
  const { properties, required = [] } = tool.inputSchema;
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new Error("会话工具参数须为对象");
  for (const field of required)
    if (!Object.hasOwn(args, field))
      throw new Error(`缺少会话工具参数 ${field}`);
  for (const [field, value] of Object.entries(args)) {
    const spec = Object.hasOwn(properties, field) && properties[field];
    if (
      !spec ||
      (spec.enum && !spec.enum.includes(value)) ||
      (spec.type === "boolean" && typeof value !== "boolean") ||
      (spec.type === "string" &&
        (typeof value !== "string" ||
          value.trim().length < spec.minLength ||
          value.length > (spec.maxLength ?? 4096))) ||
      (spec.type === "array" &&
        (!Array.isArray(value) ||
          value.length < spec.minItems ||
          value.length > spec.maxItems ||
          value.some(
            (item) =>
              typeof item !== "string" ||
              item.trim().length < spec.items.minLength ||
              item.length > 4096,
          ))) ||
      (spec.type === "integer" &&
        (!Number.isInteger(value) ||
          value < spec.minimum ||
          value > spec.maximum))
    )
      throw new Error(`会话工具参数 ${field} 无效`);
  }
  return args;
}
