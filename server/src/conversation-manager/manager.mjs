import { conversationToolName } from "./names.mjs";
import { messageView, publicStatus, threadInfo } from "./message-view.mjs";
import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { runtimeIdentity, sameAddress } from "./address.mjs";
import { join } from "node:path";
import { createConversationDirectory, deliveryBlock } from "./directory.mjs";
import { projectMessageSources } from "./message-provenance.mjs";
import { readConversation } from "./read-thread.mjs";
import { createConversationGateway } from "./gateway.mjs";
import { openConversationStore } from "./store.mjs";
import { exchangeGatewayOperation } from "../exchange/gateway-operations.mjs";
import { exchangeManagerHooks } from "../exchange/manager-hooks.mjs";
import { messageParticipant } from "./message-access.mjs";
import {
  conversationLifecycle,
  createConversationActivity,
  listConversationActivities,
  createActivitySource,
} from "./activity.mjs";
import {
  conversationArguments,
  delegationStepToolName,
  isAskTool,
  canonicalAskName,
  validateConversationKeys as validateKeys,
} from "./tools.mjs";

const receiptStates = new Set(
  "deferred queued delivered failed unknown unconfirmed".split(" "),
);
const dispatchKey = ({ runtimeId, threadId }) =>
  JSON.stringify([runtimeId, threadId]);
const replyPriority = (item) =>
  Number(item.status === "accepted" && !!item.replyTo);

export function createConversationManager({
  configDir,
  readRuntime = () => ({}),
  readDelegations = async () => [],
  retryMs = 5000,
  storeFactory = openConversationStore,
  reportError = (error) =>
    console.error("Conversation manager:", error.message),
}) {
  const backends = new Map();
  const activitySource = createActivitySource(readRuntime, readDelegations);
  const observe = createConversationActivity((runtimeId) =>
    store.activity(runtimeId),
  );
  const directory = createConversationDirectory(
    backends,
    observe,
    activitySource,
  );
  const processing = new Map();
  const reconciliationDue = new Map();
  let closed = false;
  let timer;
  let immediateScan = false;
  let store;
  const gateway = createConversationGateway(
    configDir,
    () => store?.gatewayKey,
    invoke,
  );

  function bindBackend(
    backend,
    getAdapter,
    projectThread = (thread) => thread,
    delegation,
    readHistory,
  ) {
    const runtimeId = runtimeIdentity(backend);
    for (const [id, entry] of backends)
      if (entry.backendId === backend.id) backends.delete(id);
    const entry = {
      backendId: backend.id,
      enabled: backend.enabled !== false,
      getAdapter,
      projectThread,
      delegation,
      readHistory,
    };
    backends.set(runtimeId, entry);
    store?.registerRuntime?.(backend);
    wake();
    return {
      callConversationTool: (receiver, name, args) =>
        invoke(runtimeId, receiver, name, args, entry),
      conversationToolEndpoint: {
        ...gateway.endpoint(runtimeId),
        exchangeProtocol: store?.externalScheduler ? 1 : 0,
      },
    };
  }

  function current(runtimeId, entry) {
    if (closed || !store || !entry || backends.get(runtimeId) !== entry)
      throw new Error("会话管理器连接已过期，请重试");
  }

  const participant = (...args) => messageParticipant(store, ...args);

  async function submit(sender, entry, adapter, callId, args) {
    const sending = args.action === "send";
    validateKeys(
      args,
      sending
        ? ["threadId", "body", "requestId", "expectReply"]
        : ["replyTo", "body", "requestId"],
    );
    const requestId = args.requestId ?? callId;
    if (
      !args.body ||
      typeof requestId !== "string" ||
      !requestId.trim() ||
      requestId.length > 160
    )
      throw new Error("发送和回复须提供正文及有效的请求 ID");
    if (!sending && !args.replyTo) throw new Error("回复须提供原消息 ID");
    const replyTo = sending ? null : args.replyTo;
    const recipient = sending
      ? directory.address(args.threadId)
      : participant(replyTo, sender, true).from;
    if (sameAddress(sender, recipient)) throw new Error("请选择另一个会话");
    const summarize = (item) => {
      if (
        !sameAddress(item.to, recipient) ||
        item.replyTo !== replyTo ||
        item.body !== args.body ||
        item.expectReply !== (args.expectReply === true)
      )
        throw new Error("请求 ID 已用于其他消息");
      return {
        messageId: item.id,
        requestId: item.requestId,
        status: publicStatus(item.status),
      };
    };
    const existing = store.existing(sender, requestId);
    if (existing) return summarize(existing);
    const source = await adapter.readThread(sender.threadId);
    if (!source) throw new Error("找不到发起工具调用的会话");
    current(sender.runtimeId, entry);
    const target = backends.get(recipient.runtimeId);
    const targetAdapter = target?.getAdapter();
    const destination =
      targetAdapter &&
      (await targetAdapter
        .readThread(recipient.threadId)
        .catch(() => undefined));
    current(sender.runtimeId, entry);
    const concurrent = store.existing(sender, requestId);
    if (concurrent) return summarize(concurrent);
    const item = store.insert(
      requestId,
      replyTo,
      threadInfo(source, sender),
      threadInfo(destination, recipient),
      args.body,
      args.expectReply === true,
      { source, destination },
    );
    const currentTarget = backends.get(recipient.runtimeId);
    const reason = !currentTarget?.enabled
      ? "目标会话运行时已移除或停用"
      : targetAdapter &&
          currentTarget === target &&
          target.getAdapter() === targetAdapter
        ? destination === undefined
          ? undefined
          : deliveryBlock(destination)
        : undefined;
    if (
      item.status === "accepted" &&
      reason &&
      !processing.has(dispatchKey(recipient))
    ) {
      if (store.externalScheduler) store.wait(item.id, reason);
      else store.update(item.id, "failed", { reason });
      return summarize(store.get(item.id));
    }
    if (item.status === "accepted" && !currentTarget?.getAdapter())
      store.update(item.id, "accepted", { reason: "目标会话运行时暂时离线" });
    wake(recipient);
    return summarize(item);
  }

  const readHistory = (args, runtimeId) =>
    readConversation(
      directory,
      { runtimeId },
      args,
      store.gatewayKey,
      (page, address) => projectMessageSources(page, address, store),
    );

  async function invoke(runtimeId, context, name, input, boundEntry) {
    const entry = boundEntry ?? backends.get(runtimeId);
    current(runtimeId, entry);
    if (name?.startsWith("exchange/") && entry.backendId === "agy")
      return exchangeGatewayOperation(store, runtimeId, context, name, input);
    const adapter = entry?.getAdapter();
    if (!adapter || typeof context?.threadId !== "string" || !context.threadId)
      throw new Error("会话工具需要已就绪的原生会话");
    name = conversationToolName(name);
    const args = conversationArguments(name, input);
    const actor = { runtimeId, threadId: context.threadId };
    if (isAskTool(name) || name === delegationStepToolName) {
      if (!entry.delegation) throw new Error("当前后端未接入委派模式");
      return entry.delegation(
        isAskTool(name) ? canonicalAskName(entry.backendId, name) : name,
        { ...actor, turnId: context.turnId, callId: context.callId },
        args,
      );
    }
    if (name === "list_active_threads") {
      const caller = await adapter.readThread(actor.threadId);
      if (!caller) throw new Error("找不到发起工具调用的会话");
      current(runtimeId, entry);
      const result = await directory.discover(
        { ...caller, ...actor },
        entry,
        args,
      );
      current(runtimeId, entry);
      return result;
    }
    if (name === "read_thread") {
      if (!(await adapter.readThread(actor.threadId)))
        throw new Error("找不到发起工具调用的会话");
      const result = await readHistory(args, actor.runtimeId);
      current(runtimeId, entry);
      return result;
    }
    if (args.action === "send" || args.action === "reply")
      return submit(actor, entry, adapter, context.callId, args);
    if (args.action === "status") {
      validateKeys(args, ["messageId"]);
      if (!args.messageId) throw new Error("查询状态须提供消息 ID");
      const item = participant(args.messageId, actor);
      return {
        ...messageView(item),
        replies: store.replies(item.id).map(messageView),
      };
    }
    if (args.action === "stop_waiting" || args.action === "stop_tracking") {
      validateKeys(args, ["messageId"]);
      if (!args.messageId) throw new Error("结束跟踪或等待须提供消息 ID");
      const item = participant(args.messageId, actor);
      if (
        !(store.canClose
          ? store.canClose(item.id, actor)
          : sameAddress(item.from, actor))
      )
        throw new Error("只有发送方可以结束跟踪或等待");
      if (args.action === "stop_tracking") {
        if (
          item.status === "queued" ||
          item.status === "unknown" ||
          (store.externalScheduler && item.status === "accepted")
        ) {
          store.update(item.id, "unconfirmed", {
            ...item.receipt,
            trackingEnded: "sender",
          });
          reconciliationDue.delete(item.id);
          wake(item.to);
        } else if (item.status !== "unconfirmed")
          throw new Error("仅可结束已提交且尚待核对的投递跟踪");
        return { messageId: item.id, status: "unconfirmed" };
      }
      store.stopWaiting(item.id);
      return { messageId: item.id, waitingForReply: false };
    }
    validateKeys(args, ["cursor", "limit"]);
    const limit = args.limit ?? 20;
    const cursor =
      args.cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(args.cursor);
    if (!Number.isSafeInteger(cursor) || cursor <= 0)
      throw new Error("收件箱游标无效");
    const records = store.inbox(actor, cursor, limit + 1);
    return {
      messages: records.slice(0, limit).map(messageView),
      nextCursor:
        records.length > limit ? String(records[limit - 1].sequence) : null,
    };
  }

  async function dispatch(runtimeId, entry, threadId, items, state) {
    const ordered = items.toSorted(
      (first, second) => replyPriority(second) - replyPriority(first),
    );
    let blockedSubmission = false;
    for (const item of ordered) {
      const adapter = entry.getAdapter();
      if (
        closed ||
        state.rescan ||
        backends.get(runtimeId) !== entry ||
        !adapter
      )
        return;
      const submitting = item.status === "accepted";
      const scheduled = reconciliationDue.get(item.id);
      if (submitting ? blockedSubmission : scheduled?.at > Date.now()) continue;
      let outcome;
      try {
        if (submitting) {
          const target = await adapter.readThread(threadId);
          if (
            closed ||
            state.rescan ||
            backends.get(runtimeId) !== entry ||
            entry.getAdapter() !== adapter
          )
            return;
          const reason = deliveryBlock(target);
          if (reason) {
            store.update(item.id, "failed", {
              reason,
            });
            continue;
          }
          item.to = threadInfo(target, { runtimeId, threadId });
          store.claim(item);
        }
      } catch (error) {
        store.update(item.id, "accepted", { reason: error.message });
        blockedSubmission = true;
        continue;
      }
      try {
        outcome = await (submitting
          ? adapter.deliver(item)
          : adapter.reconcile(item, item.receipt));
        if (!receiptStates.has(outcome?.status))
          throw new Error("运行时投递回执无效");
      } catch (error) {
        outcome = {
          status: submitting ? "unknown" : item.status,
          reason: error.message,
        };
      }
      const { status, ...receipt } = outcome;
      if (status === "deferred") {
        reconciliationDue.delete(item.id);
        store.update(item.id, "accepted", receipt);
        blockedSubmission = true;
        continue;
      }
      const saved = store.update(item.id, status, {
        ...(!submitting && item.receipt),
        ...receipt,
        ...(status === "queued" && {
          queuedAt: item.receipt.queuedAt || new Date().toISOString(),
        }),
        ...(item.receipt.evidence &&
          receipt.evidence && {
            evidence: { ...item.receipt.evidence, ...receipt.evidence },
          }),
      });
      if (!saved.changes) continue;
      if (status === "queued" || status === "unknown") {
        const interval = scheduled
          ? Math.min(Math.max(retryMs, 60000), scheduled.interval * 2)
          : retryMs;
        reconciliationDue.set(item.id, { interval, at: Date.now() + interval });
      } else reconciliationDue.delete(item.id);
    }
  }

  function scan() {
    timer = undefined;
    immediateScan = false;
    if (closed || !store) return;
    for (const item of store.pendingOutside(
      [...backends].filter(([, entry]) => entry.enabled).map(([id]) => id),
    )) {
      if (processing.has(dispatchKey(item.to))) continue;
      store.update(item.id, "failed", {
        ...item.receipt,
        reason: "目标会话运行时已移除或停用",
      });
      reconciliationDue.delete(item.id);
    }
    let pending = false;
    for (const [runtimeId, entry] of backends) {
      const targets = Map.groupBy(
        store.pending(runtimeId),
        (record) => record.to.threadId,
      );
      if (targets.size) pending = true;
      if (!entry.enabled || !entry.getAdapter()) continue;
      for (const [target, items] of targets) {
        const key = dispatchKey({ runtimeId, threadId: target });
        if (processing.has(key)) continue;
        const state = { rescan: false, job: null };
        processing.set(key, state);
        state.job = dispatch(runtimeId, entry, target, items, state)
          .catch(reportError)
          .finally(() => {
            processing.delete(key);
            if (state.rescan || backends.get(runtimeId) !== entry) wake();
          });
      }
    }
    if (pending && !immediateScan) {
      timer = setTimeout(scan, retryMs);
      timer.unref();
    }
  }

  function wake(recipient) {
    if (closed || !store) return;
    if (store.externalScheduler) {
      store.wake().catch(reportError);
      return;
    }
    const state = recipient && processing.get(dispatchKey(recipient));
    if (state) {
      state.rescan = true;
      return;
    }
    if (immediateScan) return;
    clearTimeout(timer);
    immediateScan = true;
    timer = setTimeout(scan, 0);
    timer.unref();
  }

  function wakeThread(backendId, threadId) {
    for (const [runtimeId, entry] of backends)
      if (entry.backendId === backendId) wake({ runtimeId, threadId });
  }

  return {
    ...exchangeManagerHooks(() => store),
    bindBackend,
    readHistory,
    projectSources: (value, backend, threadId, turnId) =>
      threadId && store
        ? projectMessageSources(
            value,
            {
              runtimeId: runtimeIdentity(backend),
              threadId: resourceTarget(threadId, backend.id).nativeId,
            },
            store,
            turnId,
          )
        : value,
    catalogRecord: directory.catalogRecord,
    async resolve(value, backendId) {
      const address = directory.address(value, directory.runtime(backendId));
      const { entry, thread } = await directory.read(address);
      return directory.describe(entry, address.runtimeId, thread);
    },
    wake,
    wakeThread,
    onNotification: (message) =>
      conversationLifecycle(message, wake, wakeThread),
    trackRevert: activitySource.trackRevert,
    async listActivity() {
      return listConversationActivities(
        backends,
        observe,
        await activitySource.snapshot(),
      );
    },
    async start() {
      try {
        await gateway.start();
        store = await storeFactory(
          join(configDir, "conversation-manager"),
          backends,
        );
      } catch (error) {
        await gateway.close();
        throw error;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try {
        await gateway.drain();
        await Promise.allSettled(
          [...processing.values()].map(({ job }) => job),
        );
      } finally {
        await store?.close();
        await gateway.close();
      }
    },
  };
}
