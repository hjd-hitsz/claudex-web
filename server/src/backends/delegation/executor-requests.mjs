import { randomUUID } from "node:crypto";
const reads = new Set([
  "thread/read",
  "thread/turns/list",
  "thread/items/list",
  "lan/agents/messages",
  "thread/backgroundTasks/list",
  "thread/backgroundTasks/read",
]);

// 超时结束等待者；原生读取的回执继续按请求 ID 接收。重试创建新修订，旧回执只结算旧读取。
export function createExecutorRequests({
  timeoutMs = 30000,
  retentionMs = 120000,
} = {}) {
  const inflight = new Map(),
    revisions = new Map(),
    completed = new Map();
  let sequence = 0;
  function call(entry, method, params, { researchStart = false } = {}) {
    if (!entry.adapter.ready)
      return Promise.reject(new Error("原生执行端正在连接"));
    const read = reads.has(method);
    const key = JSON.stringify([
      entry.runtimeId,
      entry.connectionKey,
      method,
      params,
    ]);
    if (read && inflight.has(key)) return inflight.get(key);
    const saved = completed.get(key);
    if (read && saved) {
      completed.delete(key);
      if (saved.expiresAt > Date.now()) return Promise.resolve(saved.result);
    }
    const revision = ++sequence;
    revisions.set(key, revision);
    if (revisions.size > 128) revisions.delete(revisions.keys().next().value);
    const id = randomUUID(),
      controller = new AbortController();
    const client = { ...entry.client, signal: controller.signal };
    let timer,
      retention,
      timedOut = false;
    const operation = new Promise((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer);
        clearTimeout(retention);
        entry.replies.delete(id);
      };
      entry.replies.set(id, ({ result, error }) => {
        clean();
        if (timedOut) {
          if (read && !error && revisions.get(key) === revision) {
            completed.set(key, { result, expiresAt: Date.now() + 5000 });
            if (completed.size > 32)
              completed.delete(completed.keys().next().value);
          }
          return;
        }
        if (error)
          reject(
            Object.assign(new Error(error.message), { nativeCode: error.code }),
          );
        else resolve(result);
      });
      timer = setTimeout(() => {
        timedOut = true;
        const error = Object.assign(
          new Error("原生执行端响应超时，请重试读取"),
          { code: "ETIMEDOUT", method },
        );
        if (read) controller.abort(error);
        reject(error);
        retention = setTimeout(clean, retentionMs);
        retention.unref();
      }, timeoutMs);
      Promise.resolve()
        .then(() =>
          entry.adapter.receive(client, { id, method, params }, researchStart),
        )
        .catch((error) => {
          clean();
          if (!timedOut) reject(error);
        });
    }).finally(() => {
      if (inflight.get(key) === operation) inflight.delete(key);
    });
    if (read) inflight.set(key, operation);
    return operation;
  }
  return call;
}
