import { conversationServerName as agyConversationServerName } from "../../conversation-manager/names.mjs";
export { conversationServerName as agyConversationServerName } from "../../conversation-manager/names.mjs";
import { readFile } from "node:fs/promises";
import {
  conversationMessageItem,
  formatConversationMessage,
} from "../../conversation-manager/message.mjs";

export async function acpProcessIdentity(pid) {
  if (!pid) return undefined;
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields && fields[0] !== "Z" ? fields[19] : undefined;
}

function replayContains(updates, target) {
  let candidate = "";
  for (const update of updates) {
    if (
      update.sessionUpdate !== "user_message_chunk" ||
      typeof update.content?.text !== "string"
    ) {
      candidate = "";
      continue;
    }
    const chunk = update.content.text;
    candidate = target.startsWith(candidate + chunk)
      ? candidate + chunk
      : target.startsWith(chunk)
        ? chunk
        : "";
    if (candidate === target) return true;
  }
  return false;
}

export function createAgyConversationDelivery({ store, sessions, files }) {
  const busy = (id) =>
    sessions.busy(id) ||
    files.undoing.has(id) ||
    sessions.compactions.get(id)?.status === "running";
  const describe = (session) => ({
    threadId: session.id,
    title: session.name || "新对话",
    cwd: session.cwd,
    archived: Boolean(session.archived),
    canAcceptDirectInput: !session.archived,
    discoverable: !session.archived,
    status: sessions.active.has(session.id) ? "running" : "idle",
  });
  const closed = (session) => !session || session.deleted || session.archived;
  const unavailable = (envelope) => ({
    status: envelope.deliveryPolicy?.persistentTracking ? "deferred" : "failed",
    reason: "目标 agy 会话已归档或关闭",
  });
  const evidence = (id) => ({
    turnId: id,
    itemId: id,
    source: "agy-session-prompt",
  });

  async function reconcile(envelope) {
    const id = envelope.to.threadId;
    const session = (await store.read()).sessions[id];
    const receipt = session?.peerDeliveries?.[envelope.id];
    if (receipt?.confirmed)
      return { status: "delivered", evidence: evidence(envelope.id) };
    if (!receipt && envelope.recoveredText) {
      if (busy(id))
        return { status: "unknown", reason: "等待原生结果提交结束后核对" };
      await sessions.closeForHistory(id);
      const updates = await sessions.replay(session);
      return replayContains(updates, envelope.recoveredText)
        ? {
            status: "delivered",
            evidence: { ...evidence(envelope.id), source: "agy-session-load" },
          }
        : { status: "unknown", reason: "旧结果提交缺少安全重试所需的原生回执" };
    }
    if (!receipt?.nativeId || receipt.retry)
      return closed(session)
        ? unavailable(envelope)
        : {
            status: "deferred",
            ...(envelope.deliveryPolicy && { safeToRetry: true }),
          };
    if (busy(id)) return { status: "queued", evidence: evidence(envelope.id) };
    if (session.nativeId !== receipt.nativeId)
      return { status: "unconfirmed", reason: "agy 原生会话已变更" };
    sessions.rewriting.add(id);
    try {
      await sessions.closeForHistory(id);
      if (
        receipt.processStart &&
        (await acpProcessIdentity(receipt.pid)) === receipt.processStart
      )
        return { status: "unknown", reason: "等待上次 agy ACP 进程退出" };
      const updates = await sessions.replay(session);
      const confirmed = replayContains(updates, receipt.prompt);
      await store.change((data) => {
        const current = data.sessions[id].peerDeliveries[envelope.id];
        if (confirmed) current.confirmed = true;
        else current.retry = true;
      });
      return confirmed
        ? {
            status: "delivered",
            evidence: { ...evidence(envelope.id), source: "agy-session-load" },
          }
        : closed(session)
          ? unavailable(envelope)
          : {
              status: "deferred",
              ...(envelope.deliveryPolicy && { safeToRetry: true }),
            };
    } finally {
      sessions.rewriting.delete(id);
    }
  }

  return {
    async observeThreads() {
      const { sessions: records } = await store.read();
      return {
        complete: true,
        threads: Object.values(records)
          .filter((session) => !closed(session) && busy(session.id))
          .map(describe),
      };
    },
    async readThread(id) {
      const session = (await store.read()).sessions[id];
      if (!session || session.deleted) return null;
      return {
        ...describe(session),
        ...(busy(id) && { busy: true, busyReason: "agy 会话正在执行" }),
      };
    },
    async deliver(envelope) {
      const id = envelope.to.threadId;
      const session = (await store.read()).sessions[id];
      if (closed(session)) return unavailable(envelope);
      const prior = session.peerDeliveries?.[envelope.id];
      if (prior && !prior.retry) return reconcile(envelope);
      if (busy(id)) return { status: "deferred", reason: "agy 会话正在执行" };
      const text = formatConversationMessage(
        envelope,
        agyConversationServerName,
      );
      const content = [{ type: "text", text }];
      const item = conversationMessageItem(
        { id: envelope.id, type: "userMessage", content },
        text,
        {
          serverName: agyConversationServerName,
          source: { id: envelope.id, ...envelope.from },
        },
      );
      const accepted = Promise.withResolvers();
      sessions
        .prompt(
          session,
          {
            id: envelope.id,
            items: envelope.presentationItems ?? [item],
            peerPrompt: text,
          },
          {},
          content,
          accepted,
        )
        .catch(accepted.reject);
      try {
        await accepted.promise;
        return { status: "queued", evidence: evidence(envelope.id) };
      } catch (error) {
        return { status: "deferred", reason: error.message };
      }
    },
    reconcile,
  };
}
