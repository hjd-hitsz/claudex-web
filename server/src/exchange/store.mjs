import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runtimeIdentity } from "../conversation-manager/address.mjs";
import { factPhases } from "./phases.mjs";
import { factId, generationId } from "./identity.mjs";

const kinds = [
  "runtime",
  "generation",
  "binding",
  "task",
  "exchange",
  "delivery",
  "execution_work",
  "interaction",
  "evidence_case",
];

// This database owns shadow facts only. It has no dispatch or legacy write API.
export async function openExchangeShadow(path) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(
    path,
    constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  await file.close();
  const db = new DatabaseSync(path, { timeout: 2000 });
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  if (
    tables.some(
      ({ name }) =>
        !["shadow_meta", "facts", "aliases", "observations"].includes(name),
    )
  ) {
    db.close();
    throw new Error("Refusing to alter a database outside the shadow schema");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS shadow_meta (version INTEGER PRIMARY KEY CHECK(version = 1)) STRICT;
    INSERT OR IGNORE INTO shadow_meta VALUES (1);
    CREATE TABLE IF NOT EXISTS facts (
      kind TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY(kind, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS aliases (
      runtime_id TEXT NOT NULL, binding_id TEXT NOT NULL, namespace TEXT NOT NULL,
      key TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
      PRIMARY KEY(runtime_id, binding_id, namespace, key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS observations (
      source_id TEXT NOT NULL, record_key TEXT NOT NULL, revision TEXT NOT NULL,
      record TEXT NOT NULL, PRIMARY KEY(source_id, record_key)
    ) STRICT;
  `);
  const upsert = db.prepare(`INSERT INTO facts VALUES (?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET record = excluded.record`);
  const observe = db.prepare(`INSERT INTO observations VALUES (?, ?, ?, ?)
    ON CONFLICT(source_id, record_key) DO UPDATE SET revision = excluded.revision, record = excluded.record`);
  const previous = db.prepare(
    "SELECT revision FROM observations WHERE source_id = ? AND record_key = ?",
  );
  const alias = db.prepare(
    "INSERT OR IGNORE INTO aliases VALUES (?, ?, ?, ?, ?, ?)",
  );
  const existingAlias = db.prepare(
    "SELECT * FROM aliases WHERE runtime_id = ? AND binding_id = ? AND namespace = ? AND key = ?",
  );
  function put(kind, record) {
    if (!kinds.includes(kind) || !record.id)
      throw new Error("Invalid shadow entity");
    if (factPhases[kind] && !factPhases[kind].includes(record.phase))
      throw new Error("Invalid fact phase");
    upsert.run(kind, record.id, JSON.stringify(record));
    return record.id;
  }
  return {
    path,
    async assertSource(path) {
      if ((await realpath(path)) === (await realpath(this.path)))
        throw new Error(
          "Shadow database must be separate from the source ledger",
        );
    },
    put,
    runtime(backend) {
      const id = runtimeIdentity(backend);
      put("runtime", {
        id,
        backendId: backend.id,
        type: backend.type,
        url: backend.url,
        dataDir: backend.dataDir,
        provenance: "configuration",
      });
      return id;
    },
    get: (kind, id) => {
      const row = db
        .prepare("SELECT record FROM facts WHERE kind = ? AND id = ?")
        .get(kind, id);
      return row ? JSON.parse(row.record) : null;
    },
    alias({ runtimeId, bindingId, namespace, key, targetKind, targetId }) {
      const args = [runtimeId, bindingId, namespace, key];
      const old = existingAlias.get(...args);
      if (old && (old.target_kind !== targetKind || old.target_id !== targetId))
        throw new Error("Conflicting request alias");
      alias.run(...args, targetKind, targetId);
    },
    generation(runtimeId, key, kind = "connection", metadata = {}) {
      if (!["connection", "legacy_snapshot"].includes(kind))
        throw new Error("Invalid generation kind");
      const id = generationId(runtimeId, key);
      put("generation", { ...metadata, id, runtimeId, key, kind });
      return id;
    },
    importBatch(sourceId, rows, project) {
      let imported = 0,
        skipped = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { key, revision, record } of rows) {
          if (previous.get(sourceId, key)?.revision === revision) {
            skipped++;
            continue;
          }
          project(record);
          observe.run(sourceId, key, revision, JSON.stringify(record));
          imported++;
        }
        db.exec("COMMIT");
        return { imported, skipped };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    snapshot() {
      return {
        ...Object.fromEntries(
          kinds.map((kind) => [
            kind,
            db
              .prepare("SELECT record FROM facts WHERE kind = ? ORDER BY id")
              .all(kind)
              .map(({ record }) => JSON.parse(record)),
          ]),
        ),
        aliases: db
          .prepare(
            "SELECT * FROM aliases ORDER BY runtime_id, binding_id, namespace, key",
          )
          .all(),
        observations: db
          .prepare(
            "SELECT source_id, record_key, revision FROM observations ORDER BY source_id, record_key",
          )
          .all(),
      };
    },
    // Phase 1 imports delegated work only: tasks and subagents intentionally match.
    // Split after local work or native parent-child facts are imported;
    // see docs/architecture/exchange.md#task-的任务视图与子代理投影.
    // Message shells are excluded from both work views.
    tasks(view) {
      if (!["messages", "tasks", "subagents"].includes(view))
        throw new Error("Invalid task view");
      return this.snapshot().task.filter(
        (task) => view === "messages" || task.workVisible,
      );
    },
    close: () => db.close(),
  };
}

export const sourceIdentity = (format, path) => factId("source", format, path);
