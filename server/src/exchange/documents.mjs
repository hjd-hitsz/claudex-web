function copyContainers(value) {
  if (Array.isArray(value)) return value.map(copyContainers);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, copyContainers(entry)]),
    );
  return value;
}

export function documentOperations(db, transaction) {
  const snapshots = new Map();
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
        snapshots.delete(key);
        return;
      }
      if (saved?.revision !== row.revision) {
        saved = { revision: row.revision, value: JSON.parse(row.record) };
        if (reusable) snapshots.set(key, saved);
      }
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
    atomic: transaction,
  };
}
