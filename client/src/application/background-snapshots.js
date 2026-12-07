// 列表键包含根会话、相关任务范围与连接所有者；日志沿同一文件身份的字节位置追加。
export function createBackgroundSnapshots({ rpc, resourceScope }) {
  const snapshots = new Map(),
    pending = new Map();
  const key = (params, type) => resourceScope(params, type);
  function request(params, type, action) {
    const id = key(params, type);
    if (pending.has(id)) return pending.get(id);
    const operation = Promise.resolve()
      .then(() => action(snapshots.get(id)))
      .then((value) => {
        if (key(params, type) !== id)
          throw new Error("后台任务连接已更新，请重试读取");
        const previous = snapshots.get(id);
        if (JSON.stringify(previous) === JSON.stringify(value)) return previous;
        snapshots.delete(id);
        snapshots.set(id, value);
        if (snapshots.size > 64)
          snapshots.delete(snapshots.keys().next().value);
        return value;
      })
      .finally(() => pending.delete(id));
    pending.set(id, operation);
    return operation;
  }
  return {
    scope: key,
    peek: (params) => snapshots.get(key(params, "background-output")),
    list: (params) =>
      request(params, "background-list", async (previous) => {
        const result = await rpc("thread/backgroundTasks/list", {
          ...params,
          listSnapshot: true,
          ...(previous?.revision && { knownRevision: previous.revision }),
        });
        if (!result.notModified) return result;
        if (!previous || previous.revision !== result.revision)
          throw new Error("后台任务修订已更新，请重试读取");
        return previous;
      }),
    read: (params) =>
      request(params, "background-output", async (previous) => {
        const result = await rpc("thread/backgroundTasks/read", {
          ...params,
          logCursor: true,
          ...(previous?.logIdentity && {
            logOffset: previous.nextOffset,
            logIdentity: previous.logIdentity,
            logRevision: previous.logRevision,
          }),
        });
        if (!result.logIdentity) return result;
        const append =
          previous?.logIdentity === result.logIdentity &&
          !result.reset &&
          result.offset === previous.nextOffset;
        const combined = (append ? previous.output : "") + result.output;
        let output = combined.slice(-65536);
        if (/^[\uDC00-\uDFFF]/.test(output)) output = output.slice(1);
        return {
          ...result,
          output,
          offset: result.nextOffset - new TextEncoder().encode(output).length,
          truncated:
            output.length < combined.length ||
            (append ? previous.truncated : result.truncated),
        };
      }),
  };
}
