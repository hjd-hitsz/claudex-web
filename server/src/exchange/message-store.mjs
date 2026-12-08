import { observeNativeWork } from "./native-work.mjs";
import { bindingId } from "./identity.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureConversationDirectory } from "../conversation-manager/store.mjs";
import { openExchangeLedger } from "./ledger.mjs";
import { createDeliveryEngine } from "./delivery.mjs";
import { migrateMessages } from "./migrate-messages.mjs";
import { createExchangeConnections } from "./connections.mjs";

const statusFor = {
  pending: "accepted",
  waiting: "accepted",
  submitting: "unknown",
  reconcile_pending: "unknown",
  delivered: "delivered",
  failed: "failed",
  closed_unresolved: "unconfirmed",
};
const same = (a, b) =>
  a && b && a.runtimeId === b.runtimeId && a.threadId === b.threadId;
const layer = (source, allow) => ({ source, version: 1, allow });

// Compatibility projection for the old message API. Scheduling and all Delivery
// state live exclusively in the new ledger, never in messages.sqlite.
export async function openExchangeMessageStore(
  directory,
  backends,
  { retryMs = 5000 } = {},
) {
  await ensureConversationDirectory(directory);
  const ledger = await openExchangeLedger(join(directory, "exchange.sqlite"));
  const legacyKey = await migrateMessages(directory, ledger);
  const keyPath = join(directory, "exchange-gateway-key");
  let gatewayKey;
  try {
    gatewayKey = await readFile(keyPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    gatewayKey = legacyKey ?? randomBytes(32);
    await writeFile(keyPath, gatewayKey, { flag: "wx", mode: 0o600 });
  }
  const connections = createExchangeConnections(ledger, backends);
  const engine = createDeliveryEngine({
    ledger,
    retryMs,
    async authorize(exchange) {
      const from = ledger.get("binding", exchange.from);
      const source = backends.get(from.runtimeId)?.getAdapter();
      if (!source || !(await source.readThread(from.threadId))) return false;
      const allow = ["message.accept"];
      ledger.authorizeLegacy(exchange.id, {
        target: layer("native-runtime-registration", allow),
        session: layer("native-session-observation", allow),
        task: layer("legacy-peer-contract", allow),
        entry: layer("peer-entry-v1", allow),
      });
      return true;
    },
    adapterFor: (runtime) => {
      const entry = backends.get(runtime);
      return entry?.enabled && entry.getAdapter();
    },
    generationFor: connections.current,
  });
  function record(exchange, sequence) {
    if (!exchange) return null;
    const { deliveryId, envelope = {} } = exchange;
    const delivery = ledger.get("delivery", deliveryId);
    return {
      ...envelope,
      id: exchange.id,
      body: exchange.body,
      replyTo: exchange.replyTo,
      acceptedAt: exchange.acceptedAt,
      from: ledger.get("binding", exchange.from) ?? envelope.presentationFrom,
      to: ledger.get("binding", exchange.to),
      status:
        delivery.phase === "reconcile_pending" &&
        delivery.receipt?.status === "queued"
          ? "queued"
          : statusFor[delivery.phase],
      receipt:
        delivery.receipt ??
        (delivery.reason ? { reason: delivery.reason } : {}),
      sequence:
        sequence ??
        ledger.all("exchange").findIndex(({ id }) => id === exchange.id) + 1,
      dimensions: {
        delivery,
        interaction: ledger.get("interaction", exchange.interactionId),
        executionWork:
          exchange.executionWorkId &&
          ledger.get("execution_work", exchange.executionWorkId),
        evidenceCase:
          exchange.evidenceId &&
          ledger.get("evidence_case", exchange.evidenceId),
      },
    };
  }
  const messages = () =>
    ledger
      .all("exchange")
      .map((exchange, index) =>
        exchange.executionWorkId ? null : record(exchange, index + 1),
      )
      .filter(Boolean);
  const get = (id) => record(ledger.get("exchange", id));
  engine.start();
  return {
    registerRuntime: ledger.registerRuntime,
    observeNativeThread: (backend, thread) =>
      ledger.observeNativeThread(backend, thread),
    observeNativeWork: (observation) =>
      observeNativeWork({ ledger, ...observation }),
    connectionState: connections.changed,
    canClose(id, actor) {
      const exchange = ledger.get("exchange", id);
      return same(
        ledger.get("binding", exchange.initiator ?? exchange.from),
        actor,
      );
    },
    ledger,
    engine,
    gatewayKey,
    externalScheduler: true,
    get,
    wake: (recipient) =>
      engine.pump(
        recipient
          ? bindingId(recipient.runtimeId, recipient.threadId)
          : undefined,
      ),
    existing: (sender, requestId) =>
      messages().find(
        (item) => same(item.from, sender) && item.requestId === requestId,
      ),
    insert(requestId, replyTo, from, to, body, expectReply, metadata = {}) {
      const allow = ["message.accept"];
      const id = randomUUID();
      const exchange = ledger.admit({
        id,
        from,
        to,
        body,
        key: requestId,
        namespace: "thread_chat.request",
        generationId: connections.current(from.runtimeId),
        targetGenerationId: connections.current(to.runtimeId),
        replyTo,
        required: allow,
        fulfillment: expectReply ? "peer_reply" : "none",
        layers: {
          target: layer(
            "native-session:" + to.runtimeId,
            backends.has(to.runtimeId) ? allow : [],
          ),
          session: layer(
            "native-session:" + from.runtimeId,
            metadata.source ? allow : [],
          ),
          task: layer("peer-message-contract", allow),
          entry: layer("peer-entry-v1", allow),
        },
        envelope: { requestId, expectReply, waitingForReply: expectReply },
      });
      return record(exchange);
    },
    wait(id, reason) {
      return ledger.transition(
        ledger.get("exchange", id).deliveryId,
        "waiting",
        { reason },
      );
    },
    update(id, status, receipt = {}) {
      const exchange = ledger.get("exchange", id);
      const phase =
        status === "unconfirmed"
          ? "closed_unresolved"
          : status === "failed"
            ? "failed"
            : "waiting";
      ledger.transition(exchange.deliveryId, phase, { receipt });
      return { changes: 1 };
    },
    inbox: (recipient, cursor, limit) =>
      messages()
        .filter((item) => same(item.to, recipient) && item.sequence < cursor)
        .reverse()
        .slice(0, limit),
    replies: (id) => messages().filter((item) => item.replyTo === id),
    delivery: (address, turnId, itemId) => {
      const matches = messages().filter(
        (item) =>
          same(item.to, address) &&
          item.receipt.evidence?.turnId === turnId &&
          item.receipt.evidence?.itemId === itemId,
      );
      return matches.length === 1 ? matches[0] : null;
    },
    activity(runtime) {
      const list = messages();
      const deliveredReplies = new Set(
        list
          .filter((item) => item.replyTo && item.status === "delivered")
          .map((item) => item.replyTo),
      );
      return list.flatMap((item) => {
        const collaborating = ["accepted", "queued", "unknown"].includes(
          item.status,
        );
        return [
          ...(collaborating && item.from?.runtimeId === runtime
            ? [{ threadId: item.from.threadId, activity: "collaborating" }]
            : []),
          ...(collaborating && item.to.runtimeId === runtime
            ? [{ threadId: item.to.threadId, activity: "collaborating" }]
            : []),
          ...(item.waitingForReply &&
          !["failed", "unconfirmed"].includes(item.status) &&
          item.from?.runtimeId === runtime &&
          !deliveredReplies.has(item.id)
            ? [{ threadId: item.from.threadId, activity: "waitingForPeer" }]
            : []),
        ];
      });
    },
    stopWaiting: (id) => {
      ledger.cancelWaiting(id);
      return ledger.updateEnvelope(id, (envelope) => ({
        ...envelope,
        waitingForReply: false,
      }));
    },
    async close() {
      await engine.close();
      connections.close();
      ledger.close();
    },
  };
}
