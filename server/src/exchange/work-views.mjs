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
      const rows = db.prepare("SELECT kind,record FROM entities").all();
      const byKind = Map.groupBy(
        rows.map(({ kind, record }) => ({ kind, value: JSON.parse(record) })),
        ({ kind }) => kind,
      );
      const indexed = new Map(
        [...byKind].map(([kind, values]) => [
          kind,
          new Map(values.map(({ value }) => [value.id, value])),
        ]),
      );
      const all = (kind) => [...(indexed.get(kind)?.values() ?? [])];
      return workActivity({
        all,
        get: (kind, id) => indexed.get(kind)?.get(id),
        tasks: () =>
          all("task").filter(
            (task) => task.workVisible && (task.delegated || task.nativeParent),
          ),
      });
    } finally {
      db.close();
    }
  };
}
