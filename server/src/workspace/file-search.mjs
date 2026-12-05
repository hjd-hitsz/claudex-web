import { Worker } from "node:worker_threads";

// 索引和模糊匹配由独立线程持有，文件 I/O 与同步账本查询分别推进。
export function createFileSearch() {
  let worker;
  let sequence = 0;
  let closed = false;
  const pending = new Map();

  function fail(current, error) {
    if (worker !== current) return;
    worker = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function connect() {
    if (worker) return worker;
    const current = new Worker(
      new URL("./file-search-worker.mjs", import.meta.url),
      {
        execArgv: [],
      },
    );
    worker = current;
    current.on("message", ({ id, result, error }) => {
      if (worker !== current) return;
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (!pending.size) current.unref();
      if (error) request.reject(Object.assign(new Error(error.message), error));
      else request.resolve(result);
    });
    current.on("error", (error) => fail(current, error));
    current.on("exit", (code) =>
      fail(current, new Error(`文件搜索线程已退出（${code}）`)),
    );
    return current;
  }

  return {
    search({ roots, query }) {
      if (closed) return Promise.reject(new Error("文件搜索已关闭"));
      return new Promise((resolve, reject) => {
        const current = connect();
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        current.ref();
        try {
          current.postMessage({ id, params: { roots, query } });
        } catch (error) {
          pending.delete(id);
          if (!pending.size) current.unref();
          reject(error);
        }
      });
    },
    close() {
      closed = true;
      const current = worker;
      fail(current, new Error("文件搜索已关闭"));
      return current?.terminate();
    },
  };
}
