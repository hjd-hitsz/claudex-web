// Each native read owns its process. Cache generations reject late results after
// runtime reconfiguration, an explicit account refresh, or worker shutdown.
export function createAgySnapshot({
  getBackend,
  collect,
  failure,
  retain = (result) => result,
  now = Date.now,
}) {
  let generation = 0;
  let key;
  let request;
  let snapshot;
  let expires = 0;
  let closed = false;
  let failures = 0;
  let retryAt = 0;
  const active = new Set();
  function invalidate() {
    generation++;
    request = undefined;
    snapshot = undefined;
    expires = 0;
    failures = 0;
    retryAt = 0;
    for (const controller of active) controller.abort();
  }
  return {
    invalidate,
    read({ force = false } = {}) {
      if (closed)
        return Promise.resolve(failure(new Error("agy 执行服务已停止")));
      const backend = getBackend();
      const currentKey = JSON.stringify([
        backend.id,
        backend.type,
        backend.dataDir,
        backend.executable,
        backend.stateDir,
        backend.proxy,
      ]);
      if (key !== currentKey) {
        invalidate();
        key = currentKey;
      }
      if (request) return request;
      if (snapshot && (now() < retryAt || (!force && now() < expires)))
        return Promise.resolve(snapshot);
      const revision = generation;
      const controller = new AbortController();
      active.add(controller);
      const pending = Promise.resolve()
        .then(() => collect(backend, controller.signal, { force }))
        .then((result) => {
          if (revision !== generation || closed)
            return failure(new Error("账号信息已失效，请重新读取"));
          result = retain(result, snapshot);
          snapshot = result;
          if (["ready", "partial", "empty"].includes(result.status)) {
            failures = 0;
            retryAt = 0;
            expires = now() + 55000;
          } else {
            retryAt = now() + Math.min(5000 * 2 ** failures++, 55000);
            expires = retryAt;
          }
          return result;
        })
        .catch((error) => {
          const result = failure(
            error,
            revision === generation ? snapshot : undefined,
          );
          if (revision === generation && !closed) {
            snapshot = result;
            retryAt = now() + Math.min(5000 * 2 ** failures++, 55000);
            expires = retryAt;
          }
          return result;
        })
        .finally(() => {
          active.delete(controller);
          if (request === pending) request = undefined;
        });
      request = pending;
      return pending;
    },
    close() {
      closed = true;
      invalidate();
    },
  };
}
