function copyContainers(value) {
  if (Array.isArray(value)) {
    const result = new Array(value.length);
    for (let i = 0; i < value.length; i++) result[i] = copyContainers(value[i]);
    return result;
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const key of Object.keys(value))
      result[key] = copyContainers(value[key]);
    return result;
  }
  return value;
}

export function documentOperations(
  db,
  transaction,
  { snapshotTtlMs = 60000 } = {},
) {
  const snapshots = new Map();
  const timers = new Map();
  function scheduleEviction(key) {
    const existing = timers.get(key);
    if (existing) clearTimeout(existing);
    if (!(snapshotTtlMs > 0)) return;
    const timer = setTimeout(() => {
      timers.delete(key);
      snapshots.delete(key);
    }, snapshotTtlMs);
    timer.unref?.();
    timers.set(key, timer);
  }
  function dropSnapshot(key) {
    const existing = timers.get(key);
    if (existing) {
      clearTimeout(existing);
      timers.delete(key);
    }
    snapshots.delete(key);
  }
  return {
    readDocument(key, { copy = true } = {}) {
      const reusable = !db.isTransaction;
      let saved = reusable ? snapshots.get(key) : undefined;
      const row = db
        .prepare(
          "SELECT revision, CASE WHEN revision=? THEN NULL ELSE record END AS record FROM runtime_documents WHERE key=?",
        )
        .get(saved?.revision ?? null, key);
      if (!row) {
        dropSnapshot(key);
        return;
      }
      if (saved?.revision !== row.revision) {
        saved = { revision: row.revision, value: JSON.parse(row.record) };
        if (reusable) snapshots.set(key, saved);
      }
      if (reusable) scheduleEviction(key);
      return {
        ...saved,
        value: copy ? copyContainers(saved.value) : saved.value,
      };
    },
    writeDocument(key, revision, value) {
      const record = JSON.stringify(value);
      if (revision === null) {
        db.prepare("INSERT INTO runtime_documents VALUES (?,1,?)").run(
          key,
          record,
        );
        return 1;
      }
      const changed = db
        .prepare(
          "UPDATE runtime_documents SET revision=revision+1,record=? WHERE key=? AND revision=?",
        )
        .run(record, key, revision);
      if (changed.changes !== 1)
        throw new Error("Runtime document revision changed before commit");
      return revision + 1;
    },
    clearDocumentSnapshots() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      snapshots.clear();
    },
    atomic: transaction,
  };
}
