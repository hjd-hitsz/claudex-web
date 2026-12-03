// MCP namespaces are client presentation; the bare tool name is its identity.
export const conversationServerName = "claudex_conversation";

// Receive/history aliases only. Removal shares the delegate_task deadline:
// next release (expected 2026-12-10) + 14 days; see docs/future_plan.md.
export const legacyConversationServerNames = [
  "claudex_conversations",
  "claudex_delegation",
];
export const conversationServerNames = [
  conversationServerName,
  ...legacyConversationServerNames,
];
export const isConversationServer = (name) =>
  conversationServerNames.includes(name);

// Native MCP transports normally strip namespaces before tools/call. Accept
// qualified names too when an online client forwards its previously loaded name.
export function conversationToolName(name) {
  if (typeof name !== "string") return name;
  for (const server of conversationServerNames) {
    for (const prefix of [`mcp__${server}__`, `mcp_${server}_`]) {
      if (name.startsWith(prefix)) return name.slice(prefix.length);
    }
  }
  return name;
}
