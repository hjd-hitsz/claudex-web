import { createHash } from "node:crypto";
import { nativeParams } from "./identity-mapping.mjs";

// 修订包含任务状态与所有权投影；每次先核对原生状态，再省去未变化的跨机列表响应。
export function createBackgroundListSnapshots({
  delegationRequest,
  call,
  instance,
  instances,
}) {
  const snapshots = new Map(),
    pending = new Map();
  const identity = () =>
    JSON.stringify(
      [...instances.values()].map(({ backend, historyIdentity }) => [
        backend.id,
        historyIdentity,
      ]),
    );
  return async (params, target) => {
    const { listSnapshot, knownRevision, ...query } = params;
    const owner = identity();
    const key = JSON.stringify([owner, target.backendId, query]);
    let operation = pending.get(key);
    if (!operation) {
      operation = Promise.resolve()
        .then(
          () =>
            delegationRequest("thread/backgroundTasks/list", query, target) ||
            call(
              instance(target.backendId),
              "thread/backgroundTasks/list",
              nativeParams(query, target.backendId),
            ),
        )
        .then((result) => {
          if (identity() !== owner)
            throw new Error("后台任务运行实例已更新，请重试读取");
          if (result.error) return result;
          const revision = createHash("sha256")
            .update(key)
            .update(JSON.stringify(result))
            .digest("hex");
          const previous = snapshots.get(key);
          if (previous?.revision === revision) return previous;
          const snapshot = { ...result, revision };
          snapshots.delete(key);
          snapshots.set(key, snapshot);
          if (snapshots.size > 64)
            snapshots.delete(snapshots.keys().next().value);
          return snapshot;
        })
        .finally(() => pending.delete(key));
      pending.set(key, operation);
    }
    const snapshot = await operation;
    return snapshot.revision && snapshot.revision === knownRevision
      ? { revision: snapshot.revision, notModified: true }
      : snapshot;
  };
}
