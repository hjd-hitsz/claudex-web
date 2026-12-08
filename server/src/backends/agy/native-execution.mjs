import { bindDaemonGoal } from "./goal-run-binding.mjs";
import { applyAcpUpdate } from "./acp-events.mjs";
import { randomUUID } from "node:crypto";
import { readNativeExecution } from "./tmp_function/native-execution.mjs";
import { nativeTaskFacts } from "./native-task-facts.mjs";
export { nativeTaskFacts } from "./native-task-facts.mjs";
import { goalNativeIdle } from "./goal-native.mjs";

import {
  bindNativeTurns,
  nativeInputReceipt,
  nativeRunTerminal,
  nativeStepStatus,
} from "./native-turn-binding.mjs";

const toolCallStatus = (status) => {
  const resolved = nativeStepStatus(status);
  return resolved === "running"
    ? "inProgress"
    : resolved === "completed"
      ? "completed"
      : "failed";
};

const running = new Set(["starting", "running", "unknown"]);
const notifyFor = (emit, threadId) => (method, params) =>
  emit({ method, params: { threadId, ...params } });

// Native history is authoritative for unsolicited execution. Chunks arriving
// outside a prompt retain a sync lease until their trajectory can be read.
export function createNativeExecution({
  store,
  active,
  pending,
  entries,
  emit,
  read = readNativeExecution,
}) {
  let closed = false;
  const held = new Set();
  const executing = new Set();
  const jobs = new Map();
  const busy = (id) => executing.has(id);
  const owns = (entry) =>
    entry.detached ? !entries.has(entry.id) : entries.get(entry.id) === entry;
  function late(entry, update) {
    entry.unsynced = true;
    entry.updateRevision = (entry.updateRevision || 0) + 1;
    held.add(entry.id);
    executing.add(entry.id);
    store
      .change((data) => {
        const session = data.sessions[entry.id];
        if (session && update?.sessionUpdate === "tool_call_update") {
          const turn = session.turns.find((t) =>
            t.items.some((i) => i.id === update.toolCallId),
          );
          if (turn)
            applyAcpUpdate(
              { turn, session },
              update,
              notifyFor(emit, entry.id),
            );
        }
        if (session)
          session.nativeExecution = {
            ...session.nativeExecution,
            status: "syncing",
            pendingUpdates: [
              ...(session.nativeExecution?.pendingUpdates || []),
              ...(update ? [update] : []),
            ],
          };
      })
      .then(() => {
        emit({
          method: "thread/nativeExecution/updated",
          params: { threadId: entry.id },
        });
        return sync(entry);
      })
      .catch(() => {});
  }
  async function reconcile(entry) {
    if (closed || !owns(entry)) return;
    const updateRevision = entry.updateRevision;
    const snapshot = read(entry.nativeId);
    entry.nativeTaskRead = { status: snapshot.status, error: snapshot.error };
    const data = await store.read();
    const session = data.sessions[entry.id];
    if (!session || session.deleted) return;
    if (session.nativeExecution?.status === "syncing") entry.unsynced = true;
    if (snapshot.status !== "ready") {
      if (
        entry.unsynced ||
        Object.values(session.nativeTasks || {}).some((t) =>
          running.has(t.status),
        )
      )
        held.add(entry.id);
      if (entry.unsynced) executing.add(entry.id);
      return;
    }
    const originalTurns = JSON.stringify(session.turns);
    const bindingsChanged = bindNativeTurns(session, snapshot);
    const tasks = await nativeTaskFacts(
      { ...session, nativeId: entry.nativeId },
      snapshot,
    );
    const goalSuspended = goalNativeIdle(snapshot, session, tasks);
    const live = active.get(entry.id);
    const cursor = session.nativeExecution?.cursor ?? -1;
    let unresolved = Boolean(live && entry.unsynced);
    const changed = [];
    const updates = [];
    if (!live) {
      for (const turn of session.turns) {
        const binding = turn.nativeExecution;
        if (turn.status !== "inProgress" || !binding?.runId) continue;
        const rows = snapshot.steps.filter(
          (s) =>
            s.runId === binding.runId &&
            s.trajectoryId === binding.trajectoryId,
        );
        const status = nativeRunTerminal(snapshot, rows, goalSuspended);
        if (status === "inProgress") continue;
        turn.status = status;
        turn.completedAt = rows.at(-1)?.completedAt || rows.at(-1)?.startedAt;
        changed.push(turn);
      }
      for (const step of snapshot.steps) {
        if (!step.callId) continue;
        const owner = session.turns.find((t) =>
          t.items.some((i) => i.id === step.callId),
        );
        const item = owner?.items.find((i) => i.id === step.callId);
        const settled = toolCallStatus(step.status);
        if (
          item &&
          settled !== "inProgress" &&
          ["inProgress", "pending", "running"].includes(item.status)
        ) {
          item.status = settled;
          updates.push({ turnId: owner.id, item });
        }
      }
      const boundaries = snapshot.steps.filter(
        (s) =>
          s.type === 101 &&
          s.runId &&
          s.trajectoryId &&
          (s.index > cursor ||
            session.turns.some(
              (t) =>
                t.automatic &&
                t.status === "inProgress" &&
                t.nativeExecution?.runId === s.runId &&
                t.nativeExecution?.trajectoryId === s.trajectoryId,
            )),
      );
      for (const boundary of boundaries) {
        const rows = snapshot.steps.filter(
          (s) =>
            s.runId === boundary.runId &&
            s.trajectoryId === boundary.trajectoryId,
        );
        const last = rows.at(-1);
        let turn = session.turns.find(
          (t) =>
            t.nativeExecution?.runId === boundary.runId &&
            t.nativeExecution?.trajectoryId === boundary.trajectoryId,
        );
        if (!turn) {
          turn = {
            id: randomUUID(),
            automatic: true,
            trigger: "native_background",
            status: "inProgress",
            startedAt: boundary.startedAt,
            items: [],
            nativeExecution: {
              nativeId: entry.nativeId,
              runId: boundary.runId,
              trajectoryId: boundary.trajectoryId,
              source: "SYSTEM_MESSAGE",
              notificationSource: boundary.source,
              startIndex: boundary.index,
            },
          };
          session.turns.push(turn);
        }
        bindDaemonGoal(session, snapshot, boundary, turn, entry.nativeId);
        const before = JSON.stringify(turn);
        turn.items = rows.flatMap((s) =>
          s.type === 15 && s.text
            ? [
                {
                  id: `${entry.nativeId}:${s.index}`,
                  type: "agentMessage",
                  text: s.text,
                  phase: "final_answer",
                },
              ]
            : s.callId
              ? [
                  {
                    id: s.callId,
                    type: "mcpToolCall",
                    server: "agy",
                    tool: s.tool,
                    arguments: s.arguments,
                    status: toolCallStatus(s.status),
                  },
                ]
              : [],
        );
        const gateTerminated =
          goalSuspended && last?.index === snapshot.steps.at(-1)?.index;
        turn.status = nativeRunTerminal(snapshot, rows, gateTerminated);
        if (turn.status !== "inProgress")
          turn.completedAt = last.completedAt || last.startedAt;
        else unresolved = true;
        if (before !== JSON.stringify(turn)) changed.push(turn);
      }
      const tail = snapshot.steps.at(-1);
      const collected =
        goalSuspended ||
        (snapshot.idle &&
          snapshot.fullyIdle &&
          session.turns.some(
            (turn) =>
              ["completed", "failed", "interrupted"].includes(turn.status) &&
              nativeRunTerminal(
                snapshot,
                snapshot.steps.filter(
                  (s) =>
                    s.runId === tail?.runId &&
                    s.trajectoryId === tail?.trajectoryId,
                ),
              ) !== "inProgress" &&
              turn.nativeExecution?.runId === tail?.runId &&
              turn.nativeExecution?.trajectoryId === tail?.trajectoryId,
          ));
      if (entry.unsynced && !collected) unresolved = true;
    }
    const lease =
      unresolved ||
      Object.values(tasks).some((t) => running.has(t.status)) ||
      (!snapshot.fullyIdle && !goalSuspended);
    if (unresolved) executing.add(entry.id);
    else executing.delete(entry.id);
    if (lease) held.add(entry.id);
    else held.delete(entry.id);
    const nextCursor = live
      ? cursor
      : unresolved
        ? cursor
        : (snapshot.steps.at(-1)?.index ?? cursor);
    const execution = {
      status: unresolved ? "syncing" : "ready",
      cursor: nextCursor,
      ...(unresolved &&
        session.nativeExecution?.pendingUpdates?.length && {
          pendingUpdates: session.nativeExecution.pendingUpdates,
        }),
    };
    const modified =
      JSON.stringify(session.nativeTasks) !== JSON.stringify(tasks) ||
      JSON.stringify(session.nativeExecution) !== JSON.stringify(execution) ||
      bindingsChanged ||
      changed.length ||
      updates.length;
    if (!modified) return;
    if (entry.updateRevision !== updateRevision || !owns(entry)) return;
    const committed = await store.change((data) => {
      const current = store.session(data, entry.id);
      if (
        !owns(entry) ||
        entry.updateRevision !== updateRevision ||
        active.get(entry.id) !== live ||
        JSON.stringify(current.turns) !== originalTurns
      )
        return false;
      current.nativeTasks = tasks;
      current.nativeExecution = execution;
      if (live && bindingsChanged) {
        for (const turn of session.turns) {
          const saved = current.turns.find((t) => t.id === turn.id);
          if (saved && turn.nativeExecution)
            saved.nativeExecution = turn.nativeExecution;
          if (live.turn.id === turn.id && turn.nativeExecution)
            live.turn.nativeExecution = turn.nativeExecution;
        }
      }
      if (!live && !active.has(entry.id) && owns(entry))
        current.turns = session.turns;
      return true;
    });
    if (!committed) return;
    if (!unresolved) entry.unsynced = false;
    const notify = notifyFor(emit, entry.id);
    for (const update of updates) notify("item/completed", update);
    for (const turn of changed) {
      notify("turn/started", { turn: { ...turn, status: "inProgress" } });
      for (const item of turn.items)
        notify("item/completed", { turnId: turn.id, item });
      if (turn.status !== "inProgress") notify("turn/completed", { turn });
    }
    notify("thread/nativeExecution/updated", {
      execution,
      tasks: Object.values(tasks),
    });
  }
  function sync(entry) {
    if (jobs.has(entry.id)) return jobs.get(entry.id);
    const job = reconcile(entry)
      .catch((error) => {
        entry.unsynced = true;
        held.add(entry.id);
        emit({
          method: "error",
          params: {
            threadId: entry.id,
            error: {
              message: "同步 Antigravity 执行状态失败：" + error.message,
            },
          },
        });
      })
      .finally(() => jobs.delete(entry.id));
    jobs.set(entry.id, job);
    return job;
  }
  const timer = setInterval(() => {
    for (const entry of entries.values()) if (entry.nativeId) sync(entry);
  }, 500);
  timer.unref();
  return {
    async recordGoalGate(threadId, nativeId, runId) {
      const snapshot = read(nativeId);
      if (snapshot.status !== "ready") return;
      await store.change((data) => {
        const s = store.session(data, threadId);
        if (s.nativeId !== nativeId || !s.goalRuns?.[runId]) return;
        s.goalNativeGate = {
          nativeId,
          runId,
          throughIndex: snapshot.steps.at(-1)?.index ?? -1,
        };
      });
    },
    busy,
    late,
    sync,
    async refresh(threadId) {
      const entry = entries.get(threadId);
      if (entry) {
        await sync(entry);
        return entry.nativeTaskRead;
      }
      const session = (await store.read()).sessions[threadId];
      if (!session?.nativeId) return;
      const detached = {
        id: threadId,
        nativeId: session.nativeId,
        detached: true,
        unsynced: session.nativeExecution?.status === "syncing",
      };
      await sync(detached);
      return detached.nativeTaskRead;
    },
    prepare(entry, turn, blocks) {
      turn.nativeInput = nativeInputReceipt(
        entry,
        turn,
        blocks,
        read(entry.nativeId),
      );
    },
    async capture(entry) {
      const snapshot = read(entry.nativeId);
      if (snapshot.status !== "ready") {
        late(entry);
        return;
      }
      const activity = active.get(entry.id);
      const bound = await store.change((data) => {
        const session = store.session(data, entry.id);
        if (activity) {
          const index = session.turns.findIndex(
            (t) => t.id === activity.turn.id,
          );
          if (index >= 0 && activity.turn.items)
            session.turns[index] = activity.turn;
        }
        bindNativeTurns(session, snapshot);
        if (activity) {
          const saved = session.turns.find((t) => t.id === activity.turn.id);
          if (saved?.nativeExecution)
            activity.turn.nativeExecution = saved.nativeExecution;
        }
        const binding = activity?.turn.nativeExecution;
        const last =
          binding &&
          snapshot.steps.findLast(
            (step) =>
              step.runId === binding.runId &&
              step.trajectoryId === binding.trajectoryId,
          );
        session.nativeExecution = {
          ...session.nativeExecution,
          cursor: last?.index ?? session.nativeExecution?.cursor ?? -1,
        };
        return Boolean(binding);
      });
      if (!bound) late(entry);
    },
    async canRelease(entry) {
      await sync(entry);
      return (
        !held.has(entry.id) && !active.has(entry.id) && !pending.has(entry.id)
      );
    },
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}

export { projectNativeExecutionState } from "./native-execution-state.mjs";
