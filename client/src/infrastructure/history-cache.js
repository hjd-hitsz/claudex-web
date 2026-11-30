import { historyItemJson } from "../domain/history-prefix.js";
import {
  clearHistory,
  CorruptHistoryCache,
  historyCapacity,
  historyTransaction,
  historyTtl,
  openHistoryDatabase,
  pruneHistory,
  replaceHistory,
  requestResult,
} from "./history-cache-db.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const requestGet = (store, key) => requestResult(store.get(key));

export async function historyDigest(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function encodeHistory(scope, key, items, lastActive, prefixRefs) {
  const payloads = new Map();
  const additions = await Promise.all(
    items.map(async ({ id, turnId, ...body }) => {
      const bytes = encoder.encode(historyItemJson(body));
      const key = scope + ":" + (await historyDigest(bytes));
      payloads.set(key, {
        key,
        bytes,
        size: encoder.encode(key).length + bytes.length + 16,
      });
      return [id, turnId, key];
    }),
  );
  const refs = [...prefixRefs, ...additions];
  const serialized = encoder.encode(JSON.stringify(refs));
  const signature = await historyDigest(
    encoder.encode(JSON.stringify([key, refs])),
  );
  const version = crypto.randomUUID();
  const size =
    serialized.length +
    encoder.encode(key).length +
    signature.length +
    version.length +
    24;
  return {
    payloads,
    entry: { key, lastActive, version, signature, size, refs },
  };
}

export function createHistoryCache({
  capacity = historyCapacity,
  ttl = historyTtl,
  now = Date.now,
  open = openHistoryDatabase(),
  broadcast = () => new BroadcastChannel("claudex-web-history"),
} = {}) {
  const revisions = new Map();
  const dirty = new Map();
  const changed = (key) => revisions.set(key, (revisions.get(key) ?? 0) + 1);
  const valid = (ticket) =>
    ticket && ticket.local === (revisions.get(ticket.key) ?? 0);
  let channel;
  function connect() {
    if (channel !== undefined) return;
    try {
      channel = broadcast();
      channel.onmessage = ({ data }) => {
        if (typeof data?.invalidated === "string") retire(data.invalidated);
      };
    } catch {
      channel = null;
    }
  }
  async function transaction(mode, run) {
    try {
      return await historyTransaction(open, mode, run);
    } catch (error) {
      if (error instanceof CorruptHistoryCache)
        await historyTransaction(open, "readwrite", clearHistory).catch(
          () => {},
        );
    }
  }
  async function snapshot(key) {
    if (!key || !globalThis.crypto?.subtle) return;
    connect();
    if (dirty.has(key) && !(await flushInvalidation(key))) return;
    const local = revisions.get(key) ?? 0;
    const time = now();
    return transaction("readwrite", async (stores) => {
      await pruneHistory(stores, time - ttl, capacity, 0);
      const generation = await requestGet(stores.state, "generation");
      const entry = await requestGet(stores.entries, key);
      return { key, local, generation, entry, time };
    });
  }
  async function matches(stores, ticket) {
    if (!valid(ticket) || dirty.has(ticket.key)) return false;
    const generation = await requestGet(stores.state, "generation");
    const current = await requestGet(stores.entries, ticket.key);
    return (
      valid(ticket) &&
      generation === ticket.generation &&
      current?.version === ticket.entry?.version
    );
  }
  async function restore(ticket) {
    const { entry } = ticket || {};
    if (!entry || !valid(ticket)) return;
    try {
      if (
        !Number.isFinite(entry.lastActive) ||
        entry.lastActive <= now() - ttl ||
        !Array.isArray(entry.refs) ||
        (await historyDigest(
          encoder.encode(JSON.stringify([ticket.key, entry.refs])),
        )) !== entry.signature
      )
        return;
      const payloads = await transaction("readonly", async (stores) => {
        if (!(await matches(stores, ticket))) return;
        const keys = [...new Set(entry.refs.map((ref) => ref[2]))];
        const records = await Promise.all(
          keys.map((key) => requestGet(stores.bodies, key)),
        );
        return new Map(keys.map((key, index) => [key, records[index]]));
      });
      if (!payloads || !valid(ticket)) return;
      const decoded = new Map(
        await Promise.all(
          [...payloads].map(async ([key, record]) => {
            if (
              !(record?.bytes instanceof Uint8Array) ||
              !key.endsWith(":" + (await historyDigest(record.bytes)))
            )
              throw new Error("浏览器历史正文校验失败");
            return [key, JSON.parse(decoder.decode(record.bytes))];
          }),
        ),
      );
      if (valid(ticket))
        return entry.refs.map(([id, turnId, key]) => ({
          ...decoded.get(key),
          id,
          turnId,
        }));
    } catch {
      // 校验失败时由历史加载器读取原生历史并替换缓存。
    }
  }
  async function touch(ticket) {
    return transaction("readwrite", async (stores) => {
      if (!(await matches(stores, ticket))) return false;
      const { entry } = ticket;
      if (entry.lastActive <= now() - ttl) return false;
      await requestResult(stores.entries.put({ ...entry, lastActive: now() }));
      return valid(ticket);
    });
  }
  async function save(ticket, scope, items, current, added) {
    if (!valid(ticket) || !current()) return;
    try {
      const prefixRefs = added ? ticket.entry.refs : [];
      const { payloads, entry } = await encodeHistory(
        scope,
        ticket.key,
        added ? items.slice(-added) : items,
        now(),
        prefixRefs,
      );
      const bytes = [...payloads.values()].reduce(
        (sum, body) => sum + body.size,
        entry.size,
      );
      if (bytes > capacity) return remove(ticket.key, ticket);
      await transaction("readwrite", async (stores) => {
        if (!current() || !(await matches(stores, ticket)) || !current())
          return;
        const total = await replaceHistory(
          stores,
          ticket.entry,
          entry,
          payloads,
        );
        await pruneHistory(stores, now() - ttl, capacity, total);
      });
    } catch {
      // 序列化或写入失败不影响已经从后端加载的历史。
    }
  }
  async function flushInvalidation(key) {
    const stamp = dirty.get(key);
    const pending = (stamp.pending ??= remove(key));
    const removed = await pending;
    if (dirty.get(key) !== stamp) return false;
    if (removed) dirty.delete(key);
    else stamp.pending = undefined;
    return removed;
  }
  function retire(key) {
    changed(key);
    dirty.set(key, {});
    return flushInvalidation(key);
  }
  function invalidate(key) {
    if (!key) return;
    connect();
    const removing = retire(key);
    try {
      channel?.postMessage({ invalidated: key });
    } catch {
      // 其他标签页仍会通过事务重新核对缓存版本。
    }
    return removing;
  }
  function remove(key, ticket) {
    return transaction("readwrite", async (stores) => {
      if (ticket && !(await matches(stores, ticket))) return;
      await requestResult(stores.state.put(crypto.randomUUID(), "generation"));
      const previous = await requestGet(stores.entries, key);
      if (previous) await replaceHistory(stores, previous);
      return true;
    });
  }
  return { snapshot, restore, touch, save, invalidate, valid };
}
