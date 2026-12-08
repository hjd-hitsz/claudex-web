import { access } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { resourceId } from "../../../shared/backend-identity.mjs";

export function workActivity(ledger) {
  const phases = new Set(["accepted", "starting", "running"]);
  const activeTasks = new Set();
  for (const work of ledger.all("execution_work"))
    if (phases.has(work.phase))
      activeTasks.add(ledger.get("exchange", work.exchangeId)?.taskId);
  for (const delivery of ledger.all("delivery"))
    if (!["delivered", "failed", "closed_unresolved"].includes(delivery.phase))
      activeTasks.add(ledger.get("exchange", delivery.exchangeId)?.taskId);
  return ledger
    .tasks("subagents")
    .filter(({ id }) => activeTasks.has(id))
    .flatMap((task) => {
      const owner = ledger.get("binding", task.owner);
      const runtime = owner && ledger.get("runtime", owner.runtimeId);
      return runtime
        ? [
            {
              threadId: resourceId(runtime.backendId, owner.threadId),
              sourceRuntime: owner.runtimeId,
            },
          ]
        : [];
    });
}

export function createWorkActivityReader(path) {
  return async () => {
    if (
      !(await access(path).then(
        () => true,
        (error) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      ))
    )
      return [];
    const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });
    try {
      const readEntity = db.prepare(
        "SELECT record FROM entities WHERE kind=? AND id=?",
      );
      const cache = new Map();
      const get = (kind, id) => {
        if (!id) return undefined;
        const key = `${kind}:${id}`;
        if (cache.has(key)) return cache.get(key);
        const row = readEntity.get(kind, id);
        const parsed = row ? JSON.parse(row.record) : undefined;
        cache.set(key, parsed);
        return parsed;
      };
      const activeTasks = new Set();
      for (const { record } of db
        .prepare(
          "SELECT record FROM entities WHERE kind='execution_work' AND json_extract(record,'$.phase') IN ('accepted','starting','running')",
        )
        .all()) {
        const work = JSON.parse(record);
        const taskId = get("exchange", work.exchangeId)?.taskId;
        if (taskId) activeTasks.add(taskId);
      }
      for (const { record } of db
        .prepare(
          "SELECT record FROM entities WHERE kind='delivery' AND json_extract(record,'$.phase') NOT IN ('delivered','failed','closed_unresolved')",
        )
        .all()) {
        const delivery = JSON.parse(record);
        const taskId = get("exchange", delivery.exchangeId)?.taskId;
        if (taskId) activeTasks.add(taskId);
      }
      const results = [];
      for (const id of activeTasks) {
        const task = get("task", id);
        if (!task?.workVisible || !(task.delegated || task.nativeParent))
          continue;
        const owner = get("binding", task.owner);
        const runtime = owner && get("runtime", owner.runtimeId);
        if (runtime)
          results.push({
            threadId: resourceId(runtime.backendId, owner.threadId),
            sourceRuntime: owner.runtimeId,
          });
      }
      return results;
    } finally {
      db.close();
    }
  };
}
