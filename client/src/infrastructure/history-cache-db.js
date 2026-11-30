import { browserIndexedDB } from "./storage.js";

export const historyDatabase = "claudex-web-history";
export const historyCapacity = 100_000_000;
export const historyTtl = 30 * 24 * 60 * 60 * 1000;

const stores = ["entries", "bodies", "state"];

export function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function openHistoryDatabase(database = browserIndexedDB) {
  let pending;
  return () => {
    if (!pending) {
      const opening = new Promise((resolve, reject) => {
        const source = database();
        if (!source) throw new Error("浏览器历史缓存不可用");
        const request = source.open(historyDatabase, 1);
        const timer = setTimeout(
          () => finish(null, new Error("浏览器历史缓存打开超时")),
          1500,
        );
        let finished = false;
        function finish(db, error) {
          clearTimeout(timer);
          if (finished) return db?.close();
          finished = true;
          if (error) reject(error);
          else resolve(db);
        }
        request.onupgradeneeded = ({ oldVersion }) => {
          if (oldVersion !== 0) return;
          const db = request.result;
          db.createObjectStore("entries", { keyPath: "key" }).createIndex(
            "lastActive",
            "lastActive",
          );
          db.createObjectStore("bodies", { keyPath: "key" });
          db.createObjectStore("state");
        };
        request.onerror = () => finish(null, request.error);
        request.onblocked = () =>
          finish(null, new Error("浏览器历史缓存正在升级"));
        request.onsuccess = () => {
          const db = request.result;
          const close = () => {
            db.close();
            if (pending === opening) pending = undefined;
          };
          db.onversionchange = close;
          db.onclose = close;
          finish(db);
        };
      });
      pending = opening;
      opening.catch(() => {
        if (pending === opening) pending = undefined;
      });
    }
    return pending;
  };
}

export async function historyTransaction(open, mode, run) {
  const db = await open();
  const transaction = db.transaction(stores, mode);
  const complete = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () =>
      reject(transaction.error || new Error("浏览器历史缓存事务已取消"));
  });
  complete.catch(() => {});
  const objects = Object.fromEntries(
    stores.map((key) => [key, transaction.objectStore(key)]),
  );
  try {
    const result = await run(objects);
    await complete;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // 事务可能已由浏览器终止。
    }
    throw error;
  }
}

export class CorruptHistoryCache extends Error {}

const get = (store, key) => requestResult(store.get(key));
const insert = (store, record, key) => requestResult(store.put(record, key));

export async function replaceHistory(stores, previous, entry, payloads) {
  const { entries, bodies, state } = stores;
  if (
    previous &&
    (!Array.isArray(previous.refs) ||
      !previous.refs.every(
        (ref) => Array.isArray(ref) && typeof ref[2] === "string",
      ))
  )
    throw new CorruptHistoryCache();
  const changes = new Map();
  for (const [, , key] of previous?.refs || []) changes.set(key, -1);
  for (const [, , key] of entry?.refs || [])
    changes.set(key, changes.get(key) === -1 ? 0 : (changes.get(key) ?? 1));
  let total = (await get(state, "bytes")) ?? 0;
  if (!Number.isSafeInteger(total) || total < 0)
    throw new CorruptHistoryCache();
  const adjustment = await Promise.all(
    [...changes].map(async ([key, delta]) => {
      const payload = payloads?.get(key);
      if (!delta && !payload) return 0;
      const old = await get(bodies, key);
      const data = payload || old;
      const refs = (old?.refCount ?? 0) + delta;
      if (
        !Number.isSafeInteger(refs) ||
        refs < 0 ||
        (refs > 0 && !data) ||
        (old && !(old.bytes instanceof Uint8Array))
      )
        throw new CorruptHistoryCache();
      if (refs > 0) await insert(bodies, { ...data, refCount: refs });
      else if (old) await requestResult(bodies.delete(key));
      return (refs > 0 ? data.size : 0) - (old?.size ?? 0);
    }),
  );
  total += adjustment.reduce((sum, bytes) => sum + bytes, 0);
  total += (entry?.size ?? 0) - (previous?.size ?? 0);
  if (!Number.isSafeInteger(total) || total < 0)
    throw new CorruptHistoryCache();
  if (entry) await insert(entries, entry);
  else if (previous) await requestResult(entries.delete(previous.key));
  await insert(state, total, "bytes");
  return total;
}

export async function pruneHistory(stores, cutoff, capacity, total) {
  const lru = stores.entries.index("lastActive");
  const expired = await requestResult(
    lru.getAll(IDBKeyRange.upperBound(cutoff)),
  );
  for (const entry of expired) total = await replaceHistory(stores, entry);
  while (total > capacity) {
    const oldest = await requestResult(lru.getAll(undefined, 1));
    if (!oldest.length) throw new CorruptHistoryCache();
    total = await replaceHistory(stores, oldest[0]);
  }
}

export async function clearHistory(stores) {
  await Promise.all(
    Object.values(stores).map((store) => requestResult(store.clear())),
  );
  await insert(stores.state, crypto.randomUUID(), "generation");
}
