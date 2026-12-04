import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { isTextDelta } from "../../../shared/stream-items.mjs";
import {
  contextMetrics,
  usageContext,
} from "../../../shared/delegation-context.mjs";
import {
  applyAgentEvent,
  mergeAgentHistory,
  subAgents,
} from "../domain/sub-agents.js";
import {
  readHistoryPage,
  readThreadHistory,
} from "../domain/thread-history.js";
import { matchHistoryPrefix } from "../domain/history-prefix.js";

// 快照只属于一个登录、授权链接、原生实例和连接代次。面板卸载不释放正在读取的资源。
export function createAgentHistory({
  get,
  rpc,
  onEvent,
  connection,
  peerLink,
}) {
  const entries = new Map();
  const connections = new WeakMap();
  let sequence = 0;
  function scope(agent) {
    const target = resourceTarget(agent.id);
    const backend = get().backends?.find(({ id }) => id === target.backendId);
    const socket = connection();
    if (socket && !connections.has(socket)) connections.set(socket, ++sequence);
    return JSON.stringify([
      1,
      get().auth?.username,
      get().auth?.expiresAt,
      peerLink?.(),
      socket ? connections.get(socket) : null,
      backend && [
        backend.type,
        backend.dataDir,
        backend.stateDir,
        backend.url,
        backend.executable,
        backend.args,
        backend.historyIdentity,
      ],
      agent.resourceType || "agent-history",
      target.backendId,
      target.nativeId,
      agent.delegation?.executorThreadId,
    ]);
  }
  function entryFor(agent) {
    const key = scope(agent);
    let entry = entries.get(key);
    if (entry) {
      entry.agent = agent;
      return entry;
    }
    const listeners = new Set(),
      requests = new Map();
    let state = {
      items: [],
      turns: [],
      parentMessages: [],
      errors: {},
      busy: {},
      loading: true,
    };
    let events = [],
      streaming,
      timer;
    let tailChecks = 0;
    let generation = 0;
    let persisted = [];
    let snapshotContext = {},
      liveUsage = {},
      historyCompactions = new Set();
    const liveCompactions = new Set();
    function context() {
      const added = [...liveCompactions].filter(
        (id) => !historyCompactions.has(id),
      ).length;
      return contextMetrics({
        ...snapshotContext,
        ...liveUsage,
        ...((snapshotContext.compactCount !== undefined ||
          historyCompactions.size ||
          added) && {
          compactCount:
            Math.max(
              snapshotContext.compactCount || 0,
              historyCompactions.size,
            ) + added,
        }),
      });
    }
    const current = () =>
      entries.get(key) === entry && scope(entry.agent) === key;
    function update(patch) {
      if (!current()) return;
      state = {
        ...state,
        ...(typeof patch === "function" ? patch(state) : patch),
      };
      for (const listener of listeners) listener();
    }
    function resource(name, action) {
      if (requests.has(name)) return requests.get(name);
      const epoch = generation;
      const valid = () => current() && epoch === generation;
      const commit = (patch) => {
        if (valid()) update(patch);
      };
      update((s) => ({
        errors: { ...s.errors, [name]: "" },
        busy: { ...s.busy, [name]: true },
      }));
      const operation = Promise.resolve()
        .then(() => action(valid, commit))
        .catch((error) => {
          commit((s) => ({ errors: { ...s.errors, [name]: error.message } }));
        })
        .finally(() => {
          if (requests.get(name) === operation) requests.delete(name);
          commit((s) => ({
            busy: { ...s.busy, [name]: false },
            ...(name === "body" && { loading: false }),
          }));
        });
      requests.set(name, operation);
      return operation;
    }
    const call = (method, params) =>
      rpc(method, { threadId: agent.id, ...params }, 30000);
    function metadata(force = false) {
      if (force || !state.thread || state.errors.thread) void refresh("thread");
      if (force || !state.turns.length) void refresh("turns");
      if (!entry.agent.delegation && (force || !state.messagesLoaded))
        void refresh("messages");
    }
    function refresh(name = "body") {
      if (!current() || !get().connected) return Promise.resolve();
      return resource(name, async (current, update) => {
        if (name === "thread") {
          const { thread } = await call("thread/read", { includeTurns: false });
          if (!current()) return;
          snapshotContext = {
            ...usageContext(thread.tokenUsage),
            ...thread.context,
          };
          update((s) => ({
            thread: {
              ...thread,
              context: context(),
            },
          }));
        } else if (name === "turns") {
          const turns = [];
          let cursor;
          do {
            const page = await call("thread/turns/list", {
              limit: 100,
              itemsView: "notLoaded",
              sortDirection: "desc",
              ...(cursor && { cursor }),
            });
            if (!current()) return;
            turns.push(...page.data);
            cursor = page.nextCursor;
          } while (cursor);
          update((s) => ({
            turns: [
              ...s.turns
                .filter((t) => t.live)
                .map((turn) => ({
                  ...turns.find((t) => t.id === turn.id),
                  ...turn,
                })),
              ...turns.filter(
                (turn) => !s.turns.some((t) => t.live && t.id === turn.id),
              ),
            ],
          }));
        } else if (name === "messages") {
          const { messages } = await call("lan/agents/messages", {});
          update({ parentMessages: messages || [], messagesLoaded: true });
        } else {
          const saved = persisted;
          const displayed = state.items;
          events = [];
          streaming = undefined;
          let firstPage;
          let probeError;
          let revision = state.revision;
          if (saved.length) {
            try {
              const page = await readHistoryPage(call, "thread/items/list", {
                limit: 12,
                sortDirection: "desc",
                ...(revision && { knownRevision: revision }),
              });
              if (!current()) return;
              const compatible =
                !revision ||
                !page.historyRevision ||
                page.historyRevision === revision ||
                page.historyBaseRevisions?.includes(revision);
              const tail = page.notModified
                ? []
                : compatible && matchHistoryPrefix(saved, page);
              if (tail) {
                persisted = [...saved, ...tail];
                const ids = new Set(persisted.map((item) => item.id));
                const live = page.streamingMessages?.length
                  ? { items: page.streamingMessages, eventCount: events.length }
                  : {
                      items: displayed.filter((item) => !ids.has(item.id)),
                      eventCount: 0,
                    };
                update({
                  ...(tail.length ||
                  events.length ||
                  page.streamingMessages?.length
                    ? { items: mergeAgentHistory(persisted, events, live) }
                    : {}),
                  loading: false,
                  revision: page.historyRevision,
                });
                metadata();
                return;
              }
              if (!page.nextCursor) firstPage = page;
            } catch (error) {
              probeError = error;
            }
          }
          let first = true;
          const records = await readThreadHistory(
            async (method, params) => {
              if (first && probeError) {
                first = false;
                throw probeError;
              }
              const page =
                first && firstPage
                  ? firstPage
                  : await readHistoryPage(call, method, params);
              if (!current()) return page;
              if (page.historyRevision) revision = page.historyRevision;
              first = false;
              if (page.streamingMessages)
                streaming = {
                  items: page.streamingMessages,
                  eventCount: events.length,
                };
              return page;
            },
            agent.id,
            {
              current,
              sortDirection: "desc",
              preferItemPages: true,
              onFirstPage(items) {
                if (!saved.length)
                  update({
                    items: mergeAgentHistory(items, events, streaming),
                    loading: false,
                  });
                metadata();
              },
            },
          );
          if (!current()) return;
          persisted = records;
          historyCompactions = new Set(
            records
              .filter((item) => item.type === "contextCompaction" && item.id)
              .map((item) => item.id),
          );
          update({
            items: mergeAgentHistory(records, events, streaming),
            loading: false,
            revision,
            thread: { ...state.thread, context: context() },
          });
          metadata();
        }
      });
    }
    function schedule() {
      clearTimeout(timer);
      if (!listeners.size || !current() || !get().connected) return;
      const active =
        ["running", "starting", "accepted", "waiting", "inProgress"].includes(
          entry.agent.status,
        ) || state.turns[0]?.status === "inProgress";
      if (!active && tailChecks <= 0) return;
      timer = setTimeout(async () => {
        if (!active) tailChecks--;
        await refresh();
        schedule();
      }, 1000);
    }
    entry = {
      agent,
      snapshot: () => state,
      refresh,
      subscribe(listener) {
        listeners.add(listener);
        schedule();
        return () => {
          listeners.delete(listener);
          if (!listeners.size) clearTimeout(timer);
        };
      },
      start() {
        tailChecks = Math.max(tailChecks, 3);
        void refresh().then(() => {
          metadata();
          schedule();
        });
      },
      dispose() {
        clearTimeout(timer);
      },
      event({ method, params: p }) {
        if (!current()) return;
        if (
          [agent.id, entry.agent.parentId].includes(p?.threadId) &&
          ["thread/reverted", "thread/compacted", "thread/deleted"].includes(
            method,
          )
        ) {
          generation++;
          persisted = [];
          requests.clear();
          events = [];
          streaming = undefined;
          historyCompactions.clear();
          liveCompactions.clear();
          snapshotContext = {};
          liveUsage = {};
          update({
            items: [],
            turns: [],
            thread: undefined,
            revision: undefined,
            parentMessages: [],
            messagesLoaded: false,
            busy: {},
            errors: method === "thread/deleted" ? { body: "会话已删除" } : {},
            loading: method !== "thread/deleted",
          });
          if (method === "thread/deleted") {
            tailChecks = 0;
            clearTimeout(timer);
            return;
          }
          void refresh();
          return;
        }
        if (
          p?.threadId === entry.agent.parentId &&
          p.item &&
          subAgents([p.item]).some((a) => a.id === agent.id)
        ) {
          void refresh("messages");
          if (p.item.kind === "completed") {
            tailChecks = 3;
            void refresh();
            schedule();
          }
        }
        if (p?.threadId !== agent.id) return;
        if (method === "lan/agents/transcriptUpdated") {
          tailChecks = 3;
          void refresh();
          schedule();
          return;
        }
        if (
          isTextDelta(method) ||
          ["item/started", "item/completed"].includes(method)
        ) {
          if (requests.has("body")) events.push({ method, params: p });
          update((s) => ({ items: applyAgentEvent(s.items, method, p) }));
        }
        if (["turn/started", "turn/completed"].includes(method)) {
          update((s) => ({
            turns: [
              {
                ...s.turns.find((t) => t.id === p.turn.id),
                ...p.turn,
                live: true,
              },
              ...s.turns.filter((t) => t.id !== p.turn.id),
            ],
          }));
          if (method === "turn/completed") {
            tailChecks = 3;
            void refresh();
            schedule();
          }
          if (method === "turn/started") schedule();
          if (!agent.delegation) void refresh("messages");
        }
        const usage =
          method === "thread/tokenUsage/updated" && usageContext(p.tokenUsage);
        if (usage) liveUsage = { ...liveUsage, ...usage };
        const completed =
          method === "item/completed"
            ? [p.item]
            : method === "turn/completed"
              ? p.turn.items || []
              : [];
        const before = liveCompactions.size;
        for (const item of completed)
          if (item?.type === "contextCompaction" && item.id)
            liveCompactions.add(item.id);
        if (usage || before !== liveCompactions.size)
          update((s) => ({
            thread: {
              ...s.thread,
              context: context(),
            },
          }));
      },
    };
    entries.set(key, entry);
    if (entries.size > 32)
      for (const [oldKey, old] of entries) {
        if (old !== entry && !old.observed()) {
          old.dispose();
          entries.delete(oldKey);
          break;
        }
      }
    entry.observed = () => listeners.size || requests.size;
    return entry;
  }
  onEvent((event) => {
    for (const entry of entries.values()) entry.event(event);
  });
  return {
    entry: entryFor,
    resourceScope: (params, type) =>
      JSON.stringify([
        scope({
          id: params.threadId,
          resourceType: type,
          delegation: { executorThreadId: params.executionThreadId },
        }),
        params.taskId,
        params.includeRelated,
      ]),
  };
}
