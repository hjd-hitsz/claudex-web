import { historyIsIdle, readCachedPrefix } from "./history-load-cache.js";
import { settledHistoryLength } from "../domain/history-prefix.js";
import { readThreadHistory } from "../domain/thread-history.js";
import { resourceTarget } from "../../../shared/backend-identity.mjs";

function readHistoryPage(rpc, method, params) {
  const streaming =
    !params.cursor && resourceTarget(params.threadId).backendId === "codex";
  return rpc(method, {
    ...params,
    ...(streaming && { includeStreaming: true }),
  });
}

export function historyPageReader({ rpc, get, set, current, firstPage }) {
  return async (method, params) => {
    const previous = get().items;
    const page =
      firstPage && method === "thread/items/list" && !params.cursor
        ? await firstPage()
        : await readHistoryPage(rpc, method, params);
    if (current() && page.streamingMessages) {
      const items = new Map(get().items.map((item) => [item.id, item]));
      const streamingIds = new Set(page.streamingMessages.map(({ id }) => id));
      // 首屏快照列出当前流式正文，断线前的片段由快照或原生历史接替。
      for (const item of previous)
        if (
          item.streaming &&
          !streamingIds.has(item.id) &&
          items.get(item.id) === item
        )
          items.delete(item.id);
      for (const item of page.streamingMessages)
        items.set(item.id, { ...item, streaming: true });
      if (items.size !== get().items.length || streamingIds.size)
        set({ items: [...items.values()] });
    }
    return page;
  };
}

export function prefetchThreadItems(
  rpc,
  threadId,
  get,
  turnRevisions,
  cache,
  forceHistory,
) {
  const revision = turnRevisions.get(threadId);
  const unchanged = () =>
    historyIsIdle(get(), threadId) && turnRevisions.get(threadId) === revision;
  if (!unchanged()) return;
  const params = {
    threadId,
    limit: 100,
    sortDirection: "desc",
  };
  const fetch = () => readHistoryPage(rpc, "thread/items/list", params);
  const snapshot = cache?.snapshot(threadId);
  const response = Promise.resolve(snapshot)
    .then((handle) =>
      handle?.ticket.entry && !forceHistory ? undefined : fetch(),
    )
    .then(
      (page) => () => page,
      (error) => () => {
        throw error;
      },
    );
  return {
    snapshot,
    firstPage: async () => {
      const result = await response;
      return (unchanged() && result()) || fetch();
    },
  };
}

export function createThreadHistoryLoader({
  rpc,
  get,
  set,
  transport,
  getConnectionRevision,
  historyRevision,
  opening,
  records,
  cache,
}) {
  return async function loadHistory(
    epoch = opening(),
    { onFirstPage, prepared, forceHistory } = {},
  ) {
    if (!get().current) return;
    const id = get().current.id;
    const connection = transport.connection;
    const revision = getConnectionRevision();
    const history = historyRevision();
    const turnRevision = records?.turnRevisions.get(id);
    const username = get().auth?.username;
    const previous = new Map(get().items.map((item) => [item.id, item]));
    const current = () =>
      username === get().auth?.username &&
      history === historyRevision() &&
      epoch === opening() &&
      get().current?.id === id &&
      connection === transport.connection &&
      revision === getConnectionRevision() &&
      get().connected;
    function apply(history, complete = false, replace = false) {
      if (!current()) return;
      const map = new Map(history.map((item) => [item.id, item]));
      const compactedTurns = new Set(
        complete && resourceTarget(id).backendId === "claude"
          ? history
              .filter(({ type }) => type === "contextCompaction")
              .map(({ turnId }) => turnId)
          : [],
      );
      // 只让读取期间真正更新的记录覆盖历史；首屏快照仍属于本次读取。
      for (const item of get().items) {
        const unconfirmedAgent =
          item.type === "subAgentActivity" &&
          item.kind === "completed" &&
          compactedTurns.has(item.turnId);
        if (
          previous.get(item.id) !== item ||
          (!map.has(item.id) &&
            !unconfirmedAgent &&
            (!replace ||
              item.streaming ||
              item.optimistic ||
              item.type === "userInputRequest"))
        )
          map.set(item.id, item);
      }
      const items = [...map.values()];
      set({ items });
      for (const item of history)
        if (map.get(item.id) === item) previous.set(item.id, item);
    }
    const idle = () =>
      current() &&
      historyIsIdle(get(), id) &&
      records?.turnRevisions.get(id) === turnRevision;
    const pendingCache = prepared?.snapshot || cache?.snapshot(id);
    const handle = pendingCache && (await pendingCache);
    if (!current()) return;
    let streaming = false;
    const read = async (method, params) => {
      const page = await rpc(method, params);
      streaming ||= Boolean(page.streamingMessages?.length);
      return page;
    };
    const readPage = historyPageReader({ rpc: read, get, set, current });
    const cached =
      handle?.ticket.entry &&
      !forceHistory &&
      idle() &&
      (await readCachedPrefix(readPage, id, handle, idle));
    if (!current()) return;
    const firstPage =
      cached?.firstPage && handle.valid()
        ? () => cached.firstPage
        : prepared?.firstPage;
    const fullPage = historyPageReader({
      rpc: read,
      get,
      set,
      current,
      firstPage:
        firstPage &&
        (async () => {
          const page = await firstPage();
          streaming ||= Boolean(page.streamingMessages?.length);
          return page;
        }),
    });
    const reveal =
      onFirstPage &&
      ((items) => {
        if (!current()) return;
        apply(items);
        onFirstPage();
      });
    const full = () =>
      readThreadHistory(fullPage, id, {
        current,
        onFirstPage: reveal,
      });
    const delegated =
      get().nativeDelegation && resourceTarget(id).backendId !== "agy"
        ? rpc("lan/delegation/tasks", { threadId: id }).then(
            ({ items }) => items,
          )
        : Promise.resolve([]);
    const matched = cached?.items && !streaming && idle() && handle.valid();
    if (matched) reveal?.(cached.items);
    let [loaded, delegations] = await Promise.all([
      matched ? cached.items : full(),
      delegated,
    ]);
    const invalidated = matched && handle && !handle.valid();
    if (invalidated && current()) loaded = await full();
    apply(
      [...loaded, ...delegations],
      true,
      invalidated || (Boolean(handle?.ticket.entry) && !matched && idle()),
    );
    if (handle && idle() && !streaming) {
      const length = settledHistoryLength(loaded, get().turnTimings?.[id]);
      const savedLength = matched ? loaded.length - cached.added : 0;
      if (!matched) void handle.save(loaded.slice(0, length), idle);
      else if (matched && length > savedLength)
        void handle.save(loaded.slice(0, length), idle, length - savedLength);
    }
  };
}
