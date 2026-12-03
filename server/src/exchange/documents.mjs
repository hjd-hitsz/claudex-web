export function documentOperations(db, transaction) {
  return {
    readDocument(key) {
      const row = db
        .prepare("SELECT revision, record FROM runtime_documents WHERE key=?")
        .get(key);
      return row && { revision: row.revision, value: JSON.parse(row.record) };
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
