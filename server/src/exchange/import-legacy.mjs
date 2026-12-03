import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { requestActivity } from "../conversation-manager/request-activity.mjs";
import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { factId } from "./identity.mjs";
import { sourceIdentity } from "./store.mjs";
import { legacyProjector } from "./legacy-projector.mjs";
import { legacyExecution } from "./legacy-states.mjs";

const digest = (record) =>
  createHash("sha256").update(JSON.stringify(record)).digest("hex");
const row = (key, record) => ({ key, record, revision: digest(record) });

export async function importConversationLedger(store, path) {
  await store.assertSource(path);
  const sourceId = sourceIdentity("conversation_sqlite", await realpath(path));
  // Never use openConversationStore: it repairs dispatching rows on opening.
  const source = new DatabaseSync(path, { readOnly: true, timeout: 2000 });
  let rows;
  try {
    source.exec("BEGIN");
    rows = source.prepare("SELECT * FROM messages ORDER BY sequence").all();
    source.exec("COMMIT");
  } finally {
    source.close();
  }
  const p = legacyProjector(store, sourceId);
  return store.importBatch(
    sourceId,
    rows.map((record) => row(record.id, record)),
    (record) => {
      const from = p.binding(record.sender_runtime, record.sender);
      const to = p.binding(record.recipient_runtime, record.recipient);
      const id = factId(
        "exchange",
        record.sender_runtime,
        "message",
        record.id,
      );
      const taskId = factId("task", id);
      store.put("task", {
        id: taskId,
        owner: from,
        workVisible: false,
        constraints: {},
        sourceId,
      });
      p.exchange({
        id,
        taskId,
        from,
        to,
        delivery: record.status,
        raw: { receipt: JSON.parse(record.receipt) },
        fulfillment: JSON.parse(record.record).expectReply
          ? "peer_reply"
          : "none",
        interaction: JSON.parse(record.record).waitingForReply
          ? "waiting_peer"
          : "none",
        replyTo: record.reply_to
          ? { legacyMessageId: record.reply_to, sourceId }
          : null,
      });
      p.alias(
        record.sender_runtime,
        from,
        "thread_chat.request",
        record.request,
        "exchange",
        id,
      );
      p.alias(
        record.sender_runtime,
        from,
        "thread_chat.message",
        record.id,
        "exchange",
        id,
      );
    },
  );
}

export async function importDelegationLedger(
  store,
  path,
  { format, runtimeId } = {},
) {
  if (!["agy_json", "native_json"].includes(format))
    throw new Error("Delegation ledger format is required");
  await store.assertSource(path);
  const sourceId = sourceIdentity(format, await realpath(path));
  const state = JSON.parse(await readFile(path, "utf8"));
  if (
    !state.tasks ||
    !state.receipts ||
    !state.notices ||
    (format === "agy_json" && !state.sessions)
  )
    throw new Error("Invalid legacy delegation ledger");
  const p = legacyProjector(store, sourceId);
  return store.importBatch(
    sourceId,
    [row("state", { state, runtimeId: runtimeId ?? null })],
    ({ state }) => {
      if (format === "agy_json") {
        if (!runtimeId)
          throw new Error("agy snapshot requires its owning runtimeId");
        for (const session of Object.values(state.sessions))
          p.binding(runtimeId, session.id, session.nativeId ?? null);
      }
      const tasks = new Map();
      for (const task of Object.values(state.tasks)) {
        const sourceRuntime = task.sourceRuntime || runtimeId;
        if (!sourceRuntime)
          throw new Error("Legacy task requires an explicit source runtimeId");
        const from = p.binding(
          sourceRuntime,
          format === "agy_json"
            ? task.parentId
            : resourceTarget(task.parentId).nativeId,
        );
        const taskId = factId("task", sourceRuntime, sourceId, task.id);
        store.put("task", {
          id: taskId,
          owner: from,
          workVisible: true,
          constraints: { scope: task.scope },
          sourceId,
        });
        p.alias(sourceRuntime, from, "ask.task", task.id, "task", taskId);
        const to = task.executor
          ? p.binding(task.executor.runtimeId, task.executor.threadId)
          : null;
        const exchanges = new Map();
        for (const [index, step] of task.steps.entries()) {
          const id = factId("exchange", sourceRuntime, sourceId, step.id);
          exchanges.set(step.id, id);
          const phase =
            index === task.steps.length - 1
              ? legacyExecution(task.status)
              : step.result?.status
                ? legacyExecution(step.result.status)
                : "closed_unresolved";
          p.exchange({
            id,
            taskId,
            from,
            to,
            delivery:
              step.submittedAt || step.turnId ? "delivered" : "accepted",
            fulfillment: "execution_result",
            work: {
              phase,
              legacyStepId: step.id,
              supersededAt: step.supersededAt ?? null,
            },
            interaction:
              index === task.steps.length - 1 && task.request
                ? requestActivity(
                    task.request.native?.method,
                    task.request.native?.params,
                  ) === "waitingForApproval"
                  ? "waiting_approval"
                  : "waiting_input"
                : "none",
            raw: {},
          });
          p.alias(sourceRuntime, from, "ask.step", step.id, "exchange", id);
        }
        tasks.set(task.id, {
          task,
          taskId,
          from,
          to,
          sourceRuntime,
          exchanges,
        });
      }
      for (const [key, receipt] of Object.entries(state.receipts)) {
        const item = tasks.get(receipt.taskId);
        if (!item) throw new Error("Orphan legacy receipt");
        const { taskId, from, sourceRuntime } = item;
        // Legacy receipts have no step ID. Keep stable Task ownership even when
        // later follow-ups repeat the same request text.
        p.alias(sourceRuntime, from, "ask.receipt", key, "task", taskId);
        p.alias(
          sourceRuntime,
          from,
          "ask.request",
          receipt.input.request_id,
          "task",
          taskId,
        );
      }
      for (const notice of Object.values(state.notices)) {
        const item = tasks.get(notice.taskId);
        if (!item) throw new Error("Orphan legacy notice");
        const { taskId, from, to, sourceRuntime, exchanges } = item;
        const id = factId("exchange", sourceRuntime, sourceId, notice.id);
        p.exchange({
          id,
          taskId,
          from: to,
          to: from,
          delivery: notice.status,
          raw: { receipt: notice },
          replyTo:
            exchanges.get(
              notice.stepId ?? notice.id.slice(0, -":result".length),
            ) ?? null,
        });
        p.alias(sourceRuntime, from, "ask.notice", notice.id, "exchange", id);
      }
    },
  );
}
