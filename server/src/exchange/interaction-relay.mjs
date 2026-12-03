import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Decisions commit before native responses. Transport acceptance is retained
// separately from confirmation by the owning native turn.
export function createInteractionRelay({
  store,
  executor,
  changed,
  resolved,
  wake,
}) {
  const active = new Set();
  const finalized = new Set(["resolved", "cancelled"]);
  const matches = (candidate, request) =>
    String(candidate.id) === String(request.native.id) &&
    candidate.method === request.native.method &&
    isDeepStrictEqual(candidate.params, request.native.params);
  async function complete(taskId, decisionId, turn) {
    await store.change((data) => {
      const task = data.tasks[taskId];
      const decision = task.decisions?.[decisionId];
      if (!decision) return;
      const receipt = {
        turnId: turn.id,
        status: turn.status,
        source: "native-turn",
      };
      if (finalized.has(decision.phase)) {
        (decision.observations ??= []).push(receipt);
        return;
      }
      decision.phase =
        turn.status === "interrupted" || !decision.attempts?.length
          ? "cancelled"
          : "resolved";
      decision.nativeReceipt = {
        turnId: turn.id,
        status: turn.status,
        source: "native-turn",
      };
      decision.closed = { at: Date.now(), finalPhase: decision.phase };
      if (task.request?.localId === decisionId) task.request = null;
    });
    changed?.();
  }
  async function submit(task, decision, entry) {
    if (active.has(decision.id)) return;
    active.add(decision.id);
    try {
      const pending = entry.adapter.state().params.questions || [];
      if (!pending.some((candidate) => matches(candidate, decision))) return;
      const last = decision.attempts?.at(-1);
      if (
        decision.phase === "response_submitting" &&
        last?.generationKey === entry.connectionKey
      )
        return;
      const attempt = {
        id: randomUUID(),
        generationKey: entry.connectionKey,
        nativeRequestId: decision.native.id,
        startedAt: Date.now(),
        idempotencyKey: decision.id,
      };
      await store.change((data) => {
        const current = data.tasks[task.id].decisions[decision.id];
        if (finalized.has(current.phase)) return;
        if (current.phase === "response_submitting") {
          current.phase = "decision_persisted";
          (current.observations ??= []).push({
            attemptId: current.attempts.at(-1).id,
            verdict: "refuted",
            source: "native-request-pending-after-reconnect",
            generationKey: entry.connectionKey,
          });
        }
        current.phase = "response_submitting";
        (current.attempts ??= []).push(attempt);
      });
      const fresh = (await store.read()).tasks[task.id].decisions[decision.id];
      if (finalized.has(fresh.phase)) return;
      await executor.respond(
        entry,
        decision.native,
        decision.result,
        decision.error,
      );
      await store.change((data) => {
        const current = data.tasks[task.id];
        const saved = current.decisions[decision.id];
        if (finalized.has(saved.phase)) {
          (saved.observations ??= []).push({
            source: "native-response-transport",
            attemptId: attempt.id,
            accepted: true,
          });
          return;
        }
        saved.transportAccepted = true;
        if (current.request?.localId === decision.id) current.request = null;
        if (current.status === "waiting") current.status = "running";
      });
      resolved(task.parentId, decision.id);
      changed?.();
      wake();
    } finally {
      active.delete(decision.id);
    }
  }
  return {
    async respond({ id, threadId, result, error }) {
      const task = Object.values((await store.read()).tasks).find(
        (task) => task.request?.localId === id || task.decisions?.[id],
      );
      if (!task || (threadId && task.parentId !== threadId))
        throw new Error("委派审批已结束或会话不匹配");
      const previous = task.decisions?.[id];
      if (
        previous &&
        (!isDeepStrictEqual(previous.result, result) ||
          !isDeepStrictEqual(previous.error, error))
      )
        throw new Error("该交互已经保存了不同的决定");
      if (previous && finalized.has(previous.phase)) return;
      await store.change((data) => {
        const current = data.tasks[task.id];
        const request = current.request;
        if (!current.decisions?.[id] && request?.localId !== id)
          throw new Error("委派审批已结束");
        (current.decisions ??= {})[id] ??= {
          id,
          native: request.native,
          connectionKey: request.connectionKey,
          runtimeId: request.runtimeId,
          phase: "decision_persisted",
          result,
          error,
          persistedAt: Date.now(),
        };
      });
      const saved = (await store.read()).tasks[task.id];
      await submit(saved, saved.decisions[id], await executor.resolve(saved));
    },
    async recover(task) {
      const pending = Object.values(task.decisions ?? {}).filter(
        (decision) => !finalized.has(decision.phase),
      );
      if (!pending.length) return;
      const entry = await executor.resolve(task);
      for (const decision of pending) {
        if (
          entry.adapter
            .state()
            .params.questions?.some((candidate) => matches(candidate, decision))
        )
          await submit(task, decision, entry);
        else {
          const { thread } = await executor.call(entry, "thread/read", {
            threadId: task.executor.threadId,
            includeTurns: true,
          });
          const turn = thread.turns?.find(
            ({ id }) => id === decision.native.params?.turnId,
          );
          if (
            turn &&
            ["completed", "failed", "interrupted"].includes(turn.status)
          )
            await complete(task.id, decision.id, turn);
        }
      }
    },
    async onCompletion(task, turn) {
      for (const decision of Object.values(task.decisions ?? {}))
        if (decision.native.params?.turnId === turn.id)
          await complete(task.id, decision.id, turn);
    },
  };
}
