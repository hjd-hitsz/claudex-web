// Handoffs drain acknowledged RPCs, independently of model turns and background work.
export function createRequestDrain(label, timeoutMs = 30000) {
  const pending = new Set();
  const listeners = new Set();
  return {
    get size() {
      return pending.size;
    },
    enter(key = Symbol()) {
      pending.add(key);
      return () => {
        pending.delete(key);
        if (!pending.size) for (const resolve of listeners) resolve();
      };
    },
    async wait() {
      if (!pending.size) return;
      let done, timer;
      try {
        await new Promise((resolve, reject) => {
          done = resolve;
          listeners.add(done);
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `${label}交接期限内仍有 ${pending.size} 个已受理请求未确认；原执行进程继续持有请求`,
                ),
              ),
            timeoutMs,
          );
        });
      } finally {
        clearTimeout(timer);
        listeners.delete(done);
      }
    },
  };
}
