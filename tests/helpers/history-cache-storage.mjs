import assert from "node:assert/strict";

export async function verifyHistoryStorage(browser, url) {
  const context = await browser.newContext();
  try {
    const tab = await context.newPage();
    await tab.goto(url + "/src/infrastructure/history-cache.js");
    const evidence = await tab.evaluate(async () => {
      const { createHistoryCache } =
        await import("/src/infrastructure/history-cache.js");
      const { historyCapacity, historyTtl } =
        await import("/src/infrastructure/history-cache-db.js");
      let time = 4 * historyTtl;
      const capacity = 4400;
      const cache = createHistoryCache({ capacity, now: () => time });
      const open = () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open("claudex-web-history");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      async function read(store, key) {
        const db = await open();
        try {
          return await new Promise((resolve, reject) => {
            const object = db.transaction(store).objectStore(store);
            const request = key ? object.get(key) : object.getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        } finally {
          db.close();
        }
      }
      const save = async (key, text) =>
        cache.save(
          await cache.snapshot(key),
          "demo",
          [
            {
              id: key,
              turnId: "turn",
              type: "agentMessage",
              text: text.repeat(1520),
            },
          ],
          () => true,
        );
      await save("a", "a");
      time += 10;
      await save("b", "b");
      time += 10;
      await cache.touch(await cache.snapshot("a"));
      time += 10;
      await save("c", "c");
      const entries = (await read("entries")).map(({ key }) => key);
      const bytes = await read("state", "bytes");
      const bodiesAfterEviction = (await read("bodies")).length;
      time += historyTtl - 1;
      const beforeDeadline = Boolean(
        (await cache.restore(await cache.snapshot("c")))?.length,
      );
      time++;
      const onDeadline = Boolean(
        (await cache.restore(await cache.snapshot("c")))?.length,
      );
      const bodiesAfterExpiry = (await read("bodies")).length;

      const previous = IDBObjectStore.prototype.put;
      let quota;
      IDBObjectStore.prototype.put = function (...params) {
        if (this.name === "bodies") {
          quota = "QuotaExceededError";
          throw new DOMException("Injected browser quota", quota);
        }
        return previous.apply(this, params);
      };
      try {
        await save("q", "q");
      } finally {
        IDBObjectStore.prototype.put = previous;
      }
      const failedQuotaEntryExists = Boolean(await read("entries", "q"));
      await save("q", "q");
      const recoveredAfterQuota = Boolean(
        (await cache.restore(await cache.snapshot("q")))?.length,
      );
      const future = await new Promise((resolve, reject) => {
        const request = indexedDB.open("claudex-web-history", 2);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("数据库连接未释放"));
      });
      future.close();
      const newerVersionFallback = (await cache.snapshot("q")) === undefined;
      return {
        newerVersionFallback,
        historyCapacity,
        historyTtl,
        capacity,
        entries,
        bytes,
        bodiesAfterEviction,
        beforeDeadline,
        onDeadline,
        bodiesAfterExpiry,
        quota,
        failedQuotaEntryExists,
        recoveredAfterQuota,
      };
    });
    assert.equal(evidence.historyCapacity, 100_000_000);
    assert.equal(evidence.historyTtl, 30 * 86400000);
    assert.deepEqual(evidence.entries, ["a", "c"]);
    assert(evidence.bytes <= evidence.capacity);
    assert.equal(evidence.bodiesAfterEviction, 2);
    assert.equal(evidence.beforeDeadline, true);
    assert.equal(evidence.onDeadline, false);
    assert.equal(evidence.bodiesAfterExpiry, 0);
    assert.equal(evidence.quota, "QuotaExceededError");
    assert.equal(evidence.failedQuotaEntryExists, false);
    assert.equal(evidence.recoveredAfterQuota, true);
    assert.equal(evidence.newerVersionFallback, true);
    return evidence;
  } finally {
    await context.close();
  }
}
