import { callConversationGateway } from "../../conversation-manager/gateway-client.mjs";
import { peerConversationTools } from "../../conversation-manager/tools.mjs";
import { answerAcpPermission } from "./acp-permissions.mjs";
import { agyGoalTools } from "./goal-tools.mjs";
import {
  archivedToolOutput,
  readArchivedToolOutput,
} from "./archived-tool-output.mjs";

// AGY owns native commands and subagents. This MCP bridge exposes conversation
// communication and archived output only; cross-backend delegation belongs to
// the Codex/Claude delegation service.
export function createAgyExecutionBridge({
  store,
  sessions,
  conversationEndpoint,
  goals,
  goalRuntime,
}) {
  function entryFor(token) {
    const entry = sessions().tokens.get(token);
    if (!entry) throw new Error("agy MCP 连接已过期");
    return entry;
  }
  return {
    list({ token }) {
      const entry = entryFor(token);
      const peers = conversationEndpoint?.()
        ? peerConversationTools.map(({ name }) => name)
        : [];
      entry.mcpTools = [
        ...peers,
        archivedToolOutput.name,
        ...agyGoalTools.map((t) => t.name),
      ];
      return entry.mcpTools;
    },
    mcpReady({ token }) {
      const entry = entryFor(token);
      entry.toolsReady = true;
      entry.ready?.();
      return {};
    },
    async invoke({ token, tool, input }) {
      const entry = entryFor(token);
      if (!sessions().active.has(entry.id))
        await sessions().native.refresh(entry.id);
      const session = (await store.read()).sessions[entry.id];
      const turn = session?.turns.findLast(
        (t) => t.automatic && t.status === "inProgress",
      );
      const activity =
        sessions().active.get(entry.id) ||
        (sessions().native.busy(entry.id) && {
          submitted: true,
          entry,
          turn,
          goalRunId: turn?.goalBindingEvidence && turn.goalRunId,
        });
      if (!activity?.submitted || !activity.turn || activity.entry !== entry)
        throw new Error("当前没有活动的 agy 轮次");
      if (tool === archivedToolOutput.name)
        return readArchivedToolOutput(store, entry.id, input);
      if (tool === "get_goal") return goals().get({ threadId: entry.id });
      if (tool === "update_goal")
        return goalRuntime().report(entry.id, input, activity.goalRunId);
      if (!peerConversationTools.some(({ name }) => name === tool))
        throw new Error("未知 AGY 工具");
      const endpoint = conversationEndpoint?.();
      if (!endpoint) throw new Error("会话管理器暂时离线");
      return callConversationGateway(endpoint, {
        threadId: entry.id,
        turnId: activity.turn.id,
        name: tool,
        args: input,
      });
    },
    async prepareMcp(entry, activity) {
      if (entry.toolsReady) return;
      const { signal } = activity.controller;
      signal.throwIfAborted();
      let timer, abort;
      try {
        await new Promise((resolve, reject) => {
          entry.ready = resolve;
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          timer = setTimeout(
            () => reject(new Error("会话工具仍在连接，请重试当前消息")),
            10000,
          );
        });
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        delete entry.ready;
      }
    },
    forwardingContext: (_id, blocks) => blocks,
    acpRequest: answerAcpPermission,
    wake() {},
    close() {},
    delivering: () => false,
    snapshot: async () => ({ questions: [], pending: {} }),
    readExecutorBackground: async () => [],
  };
}
