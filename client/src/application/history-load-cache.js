import { resourceTarget } from "../../../shared/backend-identity.mjs";
import {
  historyProbeLimit,
  matchHistoryPrefix,
} from "../domain/history-prefix.js";
import { isCompacting } from "../domain/compaction.js";
import { browserIndexedDB } from "../infrastructure/storage.js";
import {
  createHistoryCache,
  historyDigest,
} from "../infrastructure/history-cache.js";

export function createHistoryLoadCache(get, peerLink) {
  const cache = createHistoryCache();
  let peer;
  let fingerprint;
  async function scope(id) {
    const auth = get().auth;
    if (!auth?.authenticated || !auth.username) return;
    const link = peerLink?.();
    if (peerLink && (!link || !globalThis.crypto?.subtle)) return;
    if (link && link !== peer) {
      peer = link;
      fingerprint = historyDigest(new TextEncoder().encode(link));
    }
    const target = resourceTarget(id);
    const value = JSON.stringify([
      auth.username,
      link ? await fingerprint : null,
      target.backendId,
    ]);
    if (
      get().auth?.username !== auth.username ||
      !get().auth?.authenticated ||
      peerLink?.() !== link
    )
      return;
    return { value, key: JSON.stringify([value, target.nativeId]) };
  }
  function supported() {
    return (
      browserIndexedDB() &&
      globalThis.crypto?.subtle &&
      get().auth?.authenticated
    );
  }
  async function snapshot(id) {
    try {
      const owner = await scope(id);
      if (!owner) return;
      const ticket = await cache.snapshot(owner.key);
      if (ticket)
        return {
          ticket,
          restore: () => cache.restore(ticket),
          touch: () => cache.touch(ticket),
          save: (items, current, added) =>
            cache.save(ticket, owner.value, items, current, added),
          valid: () => cache.valid(ticket),
        };
    } catch {
      // 账号或浏览器存储暂不可用时沿用原生历史。
    }
  }
  return {
    snapshot: (id) => (supported() ? snapshot(id) : undefined),
    invalidate(id) {
      if (id && supported())
        void scope(id)
          .then((owner) => cache.invalidate(owner?.key))
          .catch(() => {});
    },
  };
}

export function historyIsIdle(state, id) {
  return (
    !state.active?.[id] &&
    !isCompacting(state.compactions?.[id]) &&
    (state.current?.id !== id || state.current.status?.type !== "active")
  );
}

export async function readCachedPrefix(read, id, handle, current) {
  if (!handle?.ticket.entry) return;
  const probe = (limit) =>
    read("thread/items/list", { threadId: id, limit, sortDirection: "desc" });
  try {
    const [saved, recent] = await Promise.all([
      handle.restore(),
      probe(historyProbeLimit),
    ]);
    if (
      !saved ||
      !current() ||
      !handle.valid() ||
      recent.streamingMessages?.length
    )
      return;
    let tail = matchHistoryPrefix(saved, recent);
    if (!tail && !recent.nextCursor) return { firstPage: recent };
    if (!tail) {
      // 近期追加较多时用首屏页继续验证，并将该页交给完整加载回退路径。
      const firstPage = await probe(100);
      if (!current() || !handle.valid()) return;
      if (firstPage.streamingMessages?.length) return { firstPage };
      tail = matchHistoryPrefix(saved, firstPage);
      if (!tail) return { firstPage };
    }
    if (
      tail &&
      current() &&
      (await handle.touch()) &&
      current() &&
      handle.valid()
    )
      return { items: [...saved, ...tail], added: tail.length };
  } catch {
    // 现有分页负责重试、错误显示和旧接口回退。
  }
}
