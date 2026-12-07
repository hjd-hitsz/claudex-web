import {
  terminalWorkspace,
  terminalSelectionKey,
  workspaceTerminalIds,
} from "../../../shared/terminal-workspace.mjs";
import { isCompacting, mergeCompactions } from "../domain/compaction.js";
import { persist } from "../infrastructure/storage.js";
import { b64decode } from "../domain/format.js";
import {
  applyTextDelta,
  canStreamItem,
  isTextDelta,
} from "../../../shared/stream-items.mjs";
import { resourceTarget } from "../../../shared/backend-identity.mjs";
export function createEvents({
  get,
  set,
  records,
  catalog,
  cache,
  messages,
  account,
  report,
  notice,
  notifications,
  updateAgyCatalogue,
  loadSkills,
}) {
  const consumedCompletions = new Set();
  function closeTerminal(processId) {
    const terminal = get().terminals[processId];
    if (!terminal) return;
    const key = terminalSelectionKey(terminal.cwd);
    if (
      localStorage.getItem(key) !== processId &&
      localStorage.getItem("cx-terminal") !== processId
    )
      return;
    const next = workspaceTerminalIds(get().terminals, terminal.cwd).find(
      (id) => id !== processId,
    );
    if (next) localStorage.setItem(key, next);
    else localStorage.removeItem(key);
    if (terminalWorkspace(terminal.cwd) !== terminalWorkspace(get().cwd))
      return;
    if (next) localStorage.setItem("cx-terminal", next);
    else {
      localStorage.removeItem("cx-terminal");
      set({ terminalOpen: false });
    }
  }
  function handle({ method, params: p = {} }) {
    if (p.threadId) {
      const { nativeId } = resourceTarget(p.threadId);
      if (nativeId.startsWith("delegation/")) return;
    }
    if (method === "lan/executionStatus") {
      if (get().active[p.threadId] === p.turnId)
        set({
          executionStatuses: { ...get().executionStatuses, [p.threadId]: p },
        });
      return;
    }
    if (method.startsWith("account/")) {
      account.handle({ method, params: p });
      return;
    }
    if (
      ["lan/compaction", "thread/compacted", "thread/reverted"].includes(
        method,
      ) ||
      (method === "item/completed" && p.item?.type === "contextCompaction") ||
      (method === "turn/completed" &&
        ["failed", "interrupted"].includes(p.turn.status))
    )
      cache?.invalidate(p.threadId);
    if (method === "lan/compaction") {
      if (!records.deletedThreads.has(p.threadId))
        set({
          compactions: mergeCompactions(
            get().compactions,
            { [p.threadId]: p.compaction },
            true,
          ),
        });
      return;
    }
    // 迟到的开始通知不能把已结算的轮次重新设为进行中。
    if (
      method === "turn/started" &&
      get().turnTimings[p.threadId]?.[p.turn.id]?.completedAt != null
    )
      return;
    if (method === "turn/started" || method === "turn/completed")
      records.turnRevisions.set(
        p.threadId,
        (records.turnRevisions.get(p.threadId) || 0) + 1,
      );
    if (method === "thread/reverted") {
      notifications?.discard?.(p.threadId);
      if (p.resetContext) {
        const compactions = { ...get().compactions };
        delete compactions[p.threadId];
        set({ compactions });
      }
      messages.handleReverted(p.threadId);
      return;
    }
    if (method === "thread/folder/updated") {
      catalog.applyThreadFolder(p.thread);
      return;
    }
    if (method === "thread/deleted") {
      notifications?.discard?.(p.threadId);
      catalog.forgetThread(p.threadId);
      return;
    }
    if (method === "lan/agy/models") {
      updateAgyCatalogue(p);
      return;
    }
    if (method === "lan/agy/commands") {
      if (get().backendId === "agy" && get().current?.id === p.threadId)
        loadSkills().catch(report);
      return;
    }
    if (method === "thread/archived") {
      notifications?.discard?.(p.threadId);
      catalog.syncArchivedThread(p.threadId);
      return;
    }
    if (method === "thread/unarchived") {
      catalog.loadThreads().catch(() => {});
      return;
    }
    if (method === "lan/terminalStarted")
      set({
        terminals: {
          ...get().terminals,
          [p.processId]: {
            buffer: "",
            running: true,
            processName: p.processName,
            owner: p.owner,
            cwd: p.cwd,
            ...(p.historyPath && {
              historyPath: p.historyPath,
              outputBytes: 0,
            }),
            ...(p.historyError && { historyError: p.historyError }),
          },
        },
      });
    if (method === "lan/terminalUpdated" && get().terminals[p.processId])
      set({
        terminals: {
          ...get().terminals,
          [p.processId]: {
            ...get().terminals[p.processId],
            processName: p.processName,
            ...(p.historyError && {
              historyError: p.historyError,
              historyPath: null,
              outputBytes: undefined,
            }),
          },
        },
      });
    if (
      ["command/exec/outputDelta", "lan/terminalOutput"].includes(method) &&
      get().terminals[p.processId]
    ) {
      const t = get().terminals[p.processId];
      const output = b64decode(p.deltaBase64);
      set({
        terminals: {
          ...get().terminals,
          [p.processId]: {
            ...t,
            buffer: (t.buffer + output).slice(-200000),
            ...(Number.isSafeInteger(p.outputBytes) && {
              outputBytes: p.outputBytes,
            }),
          },
        },
      });
    }
    if (method === "lan/terminalExit") {
      set({
        terminals: {
          ...get().terminals,
          [p.processId]: { ...get().terminals[p.processId], running: false },
        },
      });
      closeTerminal(p.processId);
    }
    if (
      method === "lan/questionResolved" ||
      method === "serverRequest/resolved"
    ) {
      const id = method === "serverRequest/resolved" ? p.requestId : p.id;
      const request = get().questions.find((q) => String(q.id) === String(id));
      if (request) messages.recordInputRequest(request);
      set({
        questions: get().questions.filter((q) => String(q.id) !== String(id)),
      });
      return;
    }
    if (method === "turn/started") {
      const entry = get().compactions[p.threadId];
      if (entry?.status === "starting" && !entry.turnId)
        set({
          compactions: {
            ...get().compactions,
            [p.threadId]: { ...entry, status: "running", turnId: p.turn.id },
          },
        });
      const turn = {
        ...p.turn,
        startedAt:
          p.turn.startedAt ??
          get().turnTimings[p.threadId]?.[p.turn.id]?.startedAt ??
          Date.now() / 1000,
      };
      records.recordTurnTimings(p.threadId, [turn]);
      records.recordThreadActivity(p.threadId, turn);
      set({ active: { ...get().active, [p.threadId]: p.turn.id } });
    }
    if (method === "turn/completed") {
      const completionKey = JSON.stringify([
        get().auth?.username,
        p.threadId,
        p.turn.id,
        p.turn.status,
      ]);
      const observedTurn = get().active[p.threadId] === p.turn.id;
      const { backendId } = resourceTarget(p.threadId);
      const nativeCompletion =
        backendId === "agy" ||
        get().backends?.some((b) => b.id === backendId && b.type === "agy");
      const firstCompletion =
        !consumedCompletions.has(completionKey) &&
        (observedTurn || nativeCompletion);
      if (firstCompletion) consumedCompletions.add(completionKey);
      account.refreshUsage();
      const entry = get().compactions[p.threadId];
      if (isCompacting(entry) && entry.turnId === p.turn.id)
        set({
          compactions: {
            ...get().compactions,
            [p.threadId]: {
              ...entry,
              status:
                p.turn.status === "completed"
                  ? "completed"
                  : p.turn.status === "interrupted"
                    ? "interrupted"
                    : "failed",
              completedAt: p.turn.completedAt ?? Date.now() / 1000,
              error: p.turn.error?.message,
            },
          },
        });
      const turn = {
        ...p.turn,
        completedAt:
          p.turn.completedAt ??
          get().turnTimings[p.threadId]?.[p.turn.id]?.completedAt ??
          Date.now() / 1000,
      };
      records.recordTurnTimings(p.threadId, [turn]);
      records.recordThreadActivity(p.threadId, turn);
      const active = { ...get().active };
      if (active[p.threadId] === p.turn.id) delete active[p.threadId];
      const unreadCompletions = { ...get().unreadCompletions };
      if (
        firstCompletion &&
        p.turn.status === "completed" &&
        !(
          records.readingThreadId === p.threadId &&
          get().current?.id === p.threadId &&
          !get().loading
        )
      )
        unreadCompletions[p.threadId] = p.turn.id;
      set({
        active,
        unreadCompletions,
      });
      if (firstCompletion && !isCompacting(entry))
        notifications?.completed(p.threadId, p.turn);
      if (get().current?.id === p.threadId) {
        if (p.turn.status === "interrupted") notice("任务已停止");
        const previous = get().turns[p.threadId] || [];
        const existing = previous.some((entry) => entry.id === p.turn.id);
        set({
          turns: {
            ...get().turns,
            [p.threadId]:
              existing && !observedTurn
                ? previous.map((entry) =>
                    entry.id === p.turn.id ? p.turn : entry,
                  )
                : [
                    p.turn,
                    ...previous.filter((entry) => entry.id !== p.turn.id),
                  ],
          },
        });
      }
      catalog.loadThreads().catch(() => {});
    }
    if (method === "thread/name/updated") {
      records.updateThreadName(p.threadId, p.threadName ?? p.name ?? null);
    }
    if (method === "thread/tokenUsage/updated")
      set({
        ...(Object.hasOwn(p, "tokenUsage") && {
          tokenUsage: {
            ...get().tokenUsage,
            [p.threadId]:
              p.tokenUsage && p.turnId
                ? { ...p.tokenUsage, turnId: p.turnId }
                : p.tokenUsage,
          },
        }),
        ...(Number.isSafeInteger(p.compactCount) && {
          compactCounts: {
            ...get().compactCounts,
            [p.threadId]: p.compactCount,
          },
        }),
      });
    if (method === "turn/diff/updated")
      set({
        diffs: { ...get().diffs, [p.threadId]: p.diff },
        turnDiffs: {
          ...get().turnDiffs,
          [p.threadId]: { ...get().turnDiffs[p.threadId], [p.turnId]: p.diff },
        },
      });
    if (method === "lan/files/undone") {
      const undoneFiles = {
        ...get().undoneFiles,
        [JSON.stringify([p.threadId, p.turnId, p.path])]: true,
      };
      persist("cx-undone-files", undoneFiles);
      set({ undoneFiles });
    }
    if (method === "turn/plan/updated")
      set({ plans: { ...get().plans, [p.threadId]: p } });
    if (p.threadId !== get().current?.id) return;
    if (method === "thread/settings/updated")
      set({
        ...(get().backendId === "agy" &&
          p.threadSettings.model && {
            model: p.threadSettings.model,
            effort: p.threadSettings.reasoningEffort || "",
          }),
        serviceTier: p.threadSettings.serviceTier ?? null,
        ...(p.threadSettings.collaborationMode?.mode && {
          mode: p.threadSettings.collaborationMode.mode,
        }),
      });
    if (method === "error" && !p.turnId && p.willRetry !== true)
      report(p.error || p.message || "任务失败");
    if (method === "item/started" || method === "item/completed") {
      if (["contextCompaction", "reasoning"].includes(p.item.type)) {
        p.item = {
          ...p.item,
          status: method === "item/started" ? "inProgress" : "completed",
        };
        const entry =
          p.item.type === "contextCompaction"
            ? get().compactions[p.threadId]
            : null;
        if (isCompacting(entry) && !entry.turnId)
          set({
            compactions: {
              ...get().compactions,
              [p.threadId]: { ...entry, turnId: p.turnId, status: "running" },
            },
          });
      }
      let questionId;
      if (p.item.type === "userMessage") {
        const text = (p.item.content || [])
          .filter((content) => content.type === "text")
          .map((content) => content.text)
          .join("\n");
        questionId = get().items.find(
          (item) =>
            item.optimistic &&
            item.questionId &&
            item.content
              .filter((content) => content.type === "text")
              .map((content) => content.text)
              .join("\n") === text,
        )?.questionId;
        const discarded = new Set(p.discardedStreamingMessageIds);
        set({
          items: get().items.filter(
            (i) =>
              !i.optimistic && !(i.turnId === p.turnId && discarded.has(i.id)),
          ),
        });
      }
      messages.put({
        ...p.item,
        turnId: p.turnId,
        ...(canStreamItem(p.item.type) && {
          streaming: method === "item/started",
        }),
        ...(questionId ? { questionId } : {}),
      });
    }
    if (isTextDelta(method)) {
      const item = get().items.find(({ id }) => id === p.itemId);
      const updated = applyTextDelta(item, method, p);
      if (updated)
        messages.put({ ...updated, streaming: true }, { streamDelta: true });
    }
  }
  return { handle, closeTerminal };
}
