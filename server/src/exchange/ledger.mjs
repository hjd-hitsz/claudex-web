import { executionFacts } from "./execution-facts.mjs";
import { evidenceCases } from "./evidence-cases.mjs";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bindingId, factId, generationId } from "./identity.mjs";
import { snapshotPolicy, permits } from "./policy.mjs";
import { targetFactPhases } from "./phases.mjs";
import { importLiveMessages } from "./live-import.mjs";
import { createAdmission } from "./admission.mjs";
import { projectExecution } from "./execution-projection.mjs";
import { observeEvidence } from "./observe-evidence.mjs";
import { documentOperations } from "./documents.mjs";
import { runtimeIdentity } from "../conversation-manager/address.mjs";

const terminal = new Set(["delivered", "failed", "closed_unresolved"]);
const transitions = {
  pending: ["submitting", "waiting", "failed", "closed_unresolved"],
  waiting: ["pending", "closed_unresolved"],
  submitting: [
    "delivered",
    "waiting",
    "reconcile_pending",
    "failed",
    "closed_unresolved",
  ],
  reconcile_pending: [
    "delivered",
    "pending",
    "waiting",
    "failed",
    "closed_unresolved",
  ],
};
// The live ledger is separate from the legacy ledgers and read-only shadow DB.
// A Linux abstract socket held by the service fences its only scheduling writer.
export async function openExchangeLedger(path) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(
    path,
    constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  await file.chmod(0o600);
  await file.close();
  const db = new DatabaseSync(path, { timeout: 2000 });
  const allowedTables = new Set([
    "live_meta",
    "entities",
    "requests",
    "attempts",
    "evidence",
    "cutovers",
    "runtime_documents",
  ]);
  if (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .some(({ name }) => !allowedTables.has(name))
  ) {
    db.close();
    throw new Error(
      "Refusing to alter a database outside the live Exchange schema",
    );
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS live_meta (version INTEGER PRIMARY KEY CHECK(version=1)) STRICT;
    INSERT OR IGNORE INTO live_meta VALUES (1);
    CREATE TABLE IF NOT EXISTS entities (kind TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(kind,id)) STRICT;
    CREATE TABLE IF NOT EXISTS requests (runtime TEXT NOT NULL, binding TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, exchange_id TEXT NOT NULL, PRIMARY KEY(runtime,binding,namespace,key)) STRICT;
    CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, delivery TEXT NOT NULL, generation TEXT NOT NULL, record TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS evidence (sequence INTEGER PRIMARY KEY, delivery TEXT NOT NULL, record TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS cutovers (obligation TEXT PRIMARY KEY, owner TEXT NOT NULL, record TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_documents (key TEXT PRIMARY KEY, revision INTEGER NOT NULL, record TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS exchange_native_task ON entities(json_extract(record,'$.envelope.nativeTaskId')) WHERE kind='exchange';
    CREATE INDEX IF NOT EXISTS attempts_delivery ON attempts(delivery);
    CREATE INDEX IF NOT EXISTS evidence_delivery ON evidence(delivery);
    CREATE INDEX IF NOT EXISTS delivery_active ON entities(id) WHERE kind='delivery' AND json_extract(record,'$.phase') NOT IN ('delivered','failed','closed_unresolved');
  `);
  const get = (kind, id) => {
    const row = db
      .prepare("SELECT record FROM entities WHERE kind=? AND id=?")
      .get(kind, id);
    return row ? JSON.parse(row.record) : null;
  };
  const all = (kind) =>
    db
      .prepare("SELECT record FROM entities WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map(({ record }) => JSON.parse(record));
  const nativeExchanges = (taskId) =>
    db
      .prepare(
        "SELECT record FROM entities WHERE kind='exchange' AND json_extract(record,'$.envelope.nativeTaskId')=?",
      )
      .all(taskId)
      .map(({ record }) => JSON.parse(record));
  const put = (kind, record) => {
    if (
      targetFactPhases[kind] &&
      !targetFactPhases[kind].includes(record.phase)
    )
      throw new Error("Invalid fact phase");
    return db
      .prepare(
        "INSERT INTO entities VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET record=excluded.record",
      )
      .run(kind, record.id, JSON.stringify(record));
  };
  function transaction(fn) {
    if (db.isTransaction) return fn();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (result?.then)
        throw new Error("Exchange transactions must be synchronous");
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const append = (delivery, record) =>
    db
      .prepare("INSERT INTO evidence(delivery,record) VALUES (?,?)")
      .run(
        delivery,
        JSON.stringify({ ...record, observedAt: new Date().toISOString() }),
      );
  const cases = evidenceCases({ get, put, append });
  const observeWork = executionFacts({ get, put, append });
  function transition(id, phase, detail = {}) {
    const current = get("delivery", id);
    if (!current) throw new Error("Delivery does not exist");
    if (terminal.has(current.phase)) {
      append(id, { kind: "late_observation", phase, detail });
      return current;
    }
    if (current.phase !== phase && !transitions[current.phase]?.includes(phase))
      throw new Error(
        `Invalid Delivery transition: ${current.phase} -> ${phase}`,
      );
    const next = {
      ...current,
      ...detail,
      id,
      phase,
      revision: current.revision + 1,
    };
    if (
      !terminal.has(phase) &&
      current.phase === phase &&
      JSON.stringify({ ...next, revision: current.revision }) ===
        JSON.stringify(current)
    )
      return current;
    if (terminal.has(phase))
      next.closed = {
        at: new Date().toISOString(),
        phase,
        revision: next.revision,
      };
    put("delivery", next);
    const exchange = get("exchange", current.exchangeId);
    if (terminal.has(phase)) {
      const evidence =
        exchange.evidenceId && get("evidence_case", exchange.evidenceId);
      if (evidence && !evidence.closed) cases.close(evidence.id, phase);
    }
    if (phase === "delivered" && exchange.replyTo) {
      const parent = get("exchange", exchange.replyTo);
      const interaction = parent && get("interaction", parent.interactionId);
      if (interaction?.phase === "waiting_peer")
        put("interaction", {
          ...interaction,
          phase: "resolved",
          replyExchangeId: exchange.id,
          closed: { at: Date.now(), finalPhase: "resolved" },
        });
    }
    return next;
  }
  function bind(address, generation) {
    if (!address?.runtimeId || !address.threadId)
      throw new Error("Explicit runtime and session identity required");
    const id = bindingId(address.runtimeId, address.threadId);
    put("binding", {
      ...get("binding", id),
      ...address,
      id,
      generationId: generation,
    });
    return id;
  }
  const admit = createAdmission({ db, get, put, bind, transaction });
  const documents = documentOperations(db, transaction);
  return {
    ...documents,
    openCase: (...args) => transaction(() => cases.open(...args)),
    observeCase: (...args) => transaction(() => cases.observe(...args)),
    closeCase: (...args) => transaction(() => cases.close(...args)),
    path,
    get,
    all,
    nativeExchanges,
    pendingExchanges(onlyBinding) {
      const deliveries = db
        .prepare(
          "SELECT record FROM entities WHERE kind='delivery' AND json_extract(record,'$.phase') NOT IN ('delivered','failed','closed_unresolved') ORDER BY rowid",
        )
        .all();
      const result = [];
      for (const { record } of deliveries) {
        const delivery = JSON.parse(record);
        const exchange = get("exchange", delivery.exchangeId);
        if (
          exchange &&
          !exchange.executionWorkId &&
          (onlyBinding === undefined || exchange.to === onlyBinding)
        )
          result.push(exchange);
      }
      return result;
    },
    attempt(id, deliveryId) {
      if (!id) return null;
      const row = db
        .prepare("SELECT record FROM attempts WHERE id=? AND delivery=?")
        .get(id, deliveryId);
      return row ? JSON.parse(row.record) : null;
    },
    admit,
    registerRuntime(backend) {
      const id = runtimeIdentity(backend);
      put("runtime", {
        id,
        backendId: backend.id,
        type: backend.type,
        url: backend.url ?? null,
        dataDir: backend.dataDir ?? null,
      });
      return id;
    },
    projectExecution: (runtimeId, task) =>
      transaction(() =>
        projectExecution(
          {
            db,
            get,
            all: () => nativeExchanges(task.id),
            put,
            transition,
            observeWork,
            cases,
          },
          runtimeId,
          task,
        ),
      ),
    importMessages: (rows, sourceId) =>
      transaction(() => importLiveMessages({ db, get, put }, rows, sourceId)),
    authorizeLegacy(id, layers) {
      return transaction(() => {
        const exchange = get("exchange", id);
        if (exchange.contract.policySnapshot) return exchange;
        const policySnapshot = snapshotPolicy(layers);
        if (!permits(policySnapshot, exchange.contract.required))
          throw new Error("Legacy Exchange capability denied");
        const next = {
          ...exchange,
          contract: {
            ...exchange.contract,
            policySnapshot,
            authorizedAt: new Date().toISOString(),
          },
        };
        put("exchange", next);
        return next;
      });
    },
    updateEnvelope(id, change) {
      return transaction(() => {
        const exchange = get("exchange", id);
        exchange.envelope = change(exchange.envelope);
        put("exchange", exchange);
      });
    },
    observeLocalExecution: (...args) => transaction(() => observeWork(...args)),
    observeNativeThread(backend, thread) {
      const runtimeId = this.registerRuntime(backend);
      const parentThreadId =
        thread.parentThreadId ??
        thread.source?.subAgent?.thread_spawn?.parent_thread_id;
      if (!thread.id || !parentThreadId) return;
      return bind(
        {
          runtimeId,
          threadId: thread.id,
          nativeParent: { runtimeId, threadId: parentThreadId },
        },
        null,
      );
    },
    cancelWaiting(id) {
      return transaction(() => {
        const exchange = get("exchange", id);
        const interaction = get("interaction", exchange.interactionId);
        if (interaction.phase === "waiting_peer")
          put("interaction", {
            ...interaction,
            phase: "cancelled",
            closed: { at: Date.now(), finalPhase: "cancelled" },
          });
      });
    },
    generation(runtimeId, key) {
      const id = generationId(runtimeId, key);
      put("generation", {
        id,
        runtimeId,
        key,
        kind: "connection",
        openedAt: new Date().toISOString(),
      });
      return id;
    },
    endGeneration(id) {
      const record = get("generation", id);
      if (record)
        put("generation", { ...record, endedAt: new Date().toISOString() });
    },
    transition: (id, phase, detail) =>
      transaction(() => transition(id, phase, detail)),
    claim(id, generation) {
      return transaction(() => {
        const delivery = get("delivery", id);
        if (delivery?.phase !== "pending") return null;
        const attempt = {
          id: randomUUID(),
          deliveryId: id,
          generationId: generation,
          startedAt: new Date().toISOString(),
          idempotencyKey: delivery.exchangeId,
        };
        db.prepare("INSERT INTO attempts VALUES (?,?,?,?)").run(
          attempt.id,
          id,
          generation,
          JSON.stringify(attempt),
        );
        const exchange = get("exchange", delivery.exchangeId);
        const evidenceId = factId("evidence", attempt.id);
        put("evidence_case", {
          id: evidenceId,
          exchangeId: exchange.id,
          attemptId: attempt.id,
          phase: "pending",
          proposition: `Native recipient accepted delivery attempt ${attempt.id}`,
          evidenceVersion: 0,
        });
        put("exchange", { ...exchange, evidenceId });
        transition(id, "submitting", { attemptId: attempt.id });
        return attempt;
      });
    },
    observe(id, attempt, phase, receipt) {
      return transaction(() => {
        const delivery = get("delivery", id);
        const known = db
          .prepare("SELECT record FROM attempts WHERE id=? AND delivery=?")
          .get(attempt.id, id);
        if (
          !known ||
          JSON.parse(known.record).generationId !== attempt.generationId
        )
          throw new Error("Receipt attempt identity mismatch");
        const nextReconcileRequired =
          phase === "waiting" && !receipt?.safeToRetry;
        if (
          !terminal.has(delivery.phase) &&
          delivery.attemptId === attempt.id &&
          delivery.phase === phase &&
          (phase === "reconcile_pending" ||
            (phase === "waiting" &&
              Boolean(delivery.reconcileRequired) === nextReconcileRequired)) &&
          JSON.stringify(delivery.receipt ?? null) ===
            JSON.stringify(receipt ?? null)
        )
          return delivery;
        append(id, {
          attemptId: attempt.id,
          generationId: attempt.generationId,
          phase,
          receipt,
        });
        const exchange = get("exchange", delivery.exchangeId);
        if (delivery.attemptId !== attempt.id || terminal.has(delivery.phase)) {
          const evidenceId =
            delivery.attemptId === attempt.id
              ? exchange.evidenceId
              : factId("evidence", attempt.id);
          if (evidenceId && get("evidence_case", evidenceId))
            observeEvidence(cases, { ...exchange, evidenceId }, phase, receipt);
          return delivery;
        }
        if (delivery.phase === "waiting" && delivery.reconcileRequired) {
          transition(id, "pending");
          transition(id, "submitting");
        }
        observeEvidence(cases, exchange, phase, receipt);
        return transition(id, phase, {
          receipt,
          reconcileRequired: phase === "waiting" && !receipt?.safeToRetry,
        });
      });
    },
    attempts: (id) =>
      db
        .prepare("SELECT record FROM attempts WHERE delivery=? ORDER BY rowid")
        .all(id)
        .map(({ record }) => JSON.parse(record)),
    evidence: (id) =>
      db
        .prepare(
          "SELECT record FROM evidence WHERE delivery=? ORDER BY sequence",
        )
        .all(id)
        .map(({ record }) => JSON.parse(record)),
    recover() {
      return transaction(() => {
        const interrupted = all("delivery").filter(
          ({ phase }) => phase === "submitting",
        );
        for (const item of interrupted)
          transition(item.id, "reconcile_pending", {
            reason: "Service restarted during submission",
          });
        return interrupted.length;
      });
    },
    cutover(obligation, owner, record) {
      return transaction(() => {
        const previous = db
          .prepare("SELECT * FROM cutovers WHERE obligation=?")
          .get(obligation);
        if (previous && previous.owner !== owner)
          throw new Error("Delivery obligation already has another writer");
        db.prepare("INSERT OR IGNORE INTO cutovers VALUES (?,?,?)").run(
          obligation,
          owner,
          JSON.stringify(record),
        );
      });
    },
    tasks(view) {
      if (!["messages", "tasks", "subagents"].includes(view))
        throw new Error("Invalid Task view");
      return all("task").filter(
        (task) =>
          view === "messages" ||
          (task.workVisible &&
            (view !== "subagents" || task.delegated || task.nativeParent)),
      );
    },
    close() {
      documents.clearDocumentSnapshots();
      db.close();
    },
  };
}
