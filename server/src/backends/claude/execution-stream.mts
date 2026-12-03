import { applyTextDelta } from "../../../../shared/stream-items.mjs";
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ActiveExecution,
  ExecutionTurn,
  SessionDependencies,
  StreamingItem,
} from "./execution-types.d.mts";

export function mergeLiveTurn(
  records: ExecutionTurn[],
  byId: Map<string, ExecutionTurn>,
  live: ExecutionTurn | undefined,
) {
  if (!live) return;
  const recorded = byId.get(live.id);
  if (!recorded) {
    records.push({ ...live, items: [...live.items] });
    return;
  }
  const known = new Set(recorded.items.map(({ id }) => id));
  recorded.items.push(...live.items.filter(({ id }) => !known.has(id)));
}

export function createExecutionStream({
  threadId,
  emit,
  save,
}: Pick<SessionDependencies, "emit" | "save"> & { threadId: string }) {
  const stopReasons = new Map<
    string,
    NonNullable<SDKAssistantMessage["message"]["stop_reason"]>
  >();
  let messageId: string | undefined;

  async function accept(
    event: SDKPartialAssistantMessage["event"],
    active: ActiveExecution,
  ) {
    const turnId = active.turn.id;
    const params = { threadId, turnId };
    if (event.type === "message_start") messageId = event.message.id;
    if (!messageId) return;
    if (event.type === "message_delta" && event.delta.stop_reason) {
      stopReasons.set(messageId, event.delta.stop_reason);
      if (event.delta.stop_reason === "end_turn") {
        for (const item of active.turn.items) {
          if (
            item.type !== "agentMessage" ||
            !item.id.startsWith(`${messageId}-`)
          )
            continue;
          item.type = active.turn.mode === "plan" ? "plan" : "agentMessage";
          item.phase = "final_answer";
          emit("item/completed", { ...params, item: { ...item } });
        }
        await save(threadId, (s) => ({
          ...s,
          turns: { ...s.turns, [turnId]: active.turn },
        }));
      }
    }
    if (event.type !== "content_block_delta") return;
    if (active.status) {
      active.status = null;
      emit("lan/executionStatus", { ...params, kind: "working" });
    }
    const { delta, index } = event;
    const id = `${messageId}-${index}`;
    function publish(
      method: string,
      update: { delta: string; summaryIndex?: number; summaryTitle?: string },
    ) {
      const event = { ...params, ...update, itemId: id };
      const items = (active.streamingItems ??= new Map());
      items.set(
        id,
        applyTextDelta(items.get(id), method, event) as StreamingItem,
      );
      emit(method, event);
    }
    if (delta.type === "text_delta") {
      publish(
        active.turn.mode === "plan"
          ? "item/plan/delta"
          : "item/agentMessage/delta",
        { delta: delta.text },
      );
    }
    if (delta.type === "thinking_delta") {
      publish("item/reasoning/summaryTextDelta", {
        summaryIndex: 0,
        summaryTitle: "思考",
        delta: delta.thinking,
      });
    }
  }

  return { accept, stopReasons };
}
