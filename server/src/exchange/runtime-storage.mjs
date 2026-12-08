import { isDeepStrictEqual } from "node:util";
import { runtimeView } from "./runtime-view.mjs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { openExchangeLedger } from "./ledger.mjs";
import { openExchangeShadow, sourceIdentity } from "./store.mjs";
import { importDelegationLedger } from "./import-legacy.mjs";
import { projectRuntimeDocument } from "./document-projection.mjs";
import { encodeRuntimeDocument } from "./runtime-codec.mjs";

// A runtime owns one document. Its durable mutation, four-dimensional facts,
// and result outbox commit together; the former JSON remains a rollback image.
export function createExchangeRuntimeStorage(path, initial, options) {
  let opened;
  let closing;
  let writing = Promise.resolve();
  async function initialize() {
    const ledger = await openExchangeLedger(options.ledgerPath);
    const key = resolve(path);
    if (!ledger.readDocument(key, { copy: false })) {
      let bytes;
      try {
        bytes = await readFile(path);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const current = bytes ? JSON.parse(bytes) : structuredClone(initial);
      if (bytes) {
        const shadow = await openExchangeShadow(
          join(dirname(options.ledgerPath), "exchange-shadow.sqlite"),
        );
        try {
          await importDelegationLedger(shadow, path, options);
        } finally {
          shadow.close();
        }
      }
      const source = bytes ? await realpath(path) : key;
      const sourceId = sourceIdentity(options.format, source);
      const legacyMode = bytes ? (await stat(path)).mode & 0o777 : null;
      ledger.atomic(() => {
        if (ledger.readDocument(key, { copy: false })) return;
        ledger.writeDocument(key, null, encodeRuntimeDocument(current));
        projectRuntimeDocument(ledger, current, options);
        ledger.cutover(sourceId, "exchange-runtime-document", {
          source,
          legacySha256: bytes
            ? createHash("sha256").update(bytes).digest("hex")
            : null,
          legacyMode,
          rollback: "retained-readonly",
          switchedAt: new Date().toISOString(),
        });
      });
    }
    return { ledger, key };
  }
  const open = () => (opened ??= initialize());
  function serialize(action) {
    const job = writing.then(action);
    writing = job.catch(() => {});
    return job;
  }
  return {
    read: () =>
      serialize(async () => {
        const { ledger, key } = await open();
        return runtimeView(ledger, ledger.readDocument(key).value);
      }),
    readSnapshot: () =>
      serialize(async () => {
        const { ledger, key } = await open();
        return runtimeView(
          ledger,
          ledger.readDocument(key, { copy: false }).value,
        );
      }),
    update(change, readCurrent = true, validateBeforeCommit) {
      return serialize(async () => {
        const { ledger, key } = await open();
        const saved = ledger.readDocument(key, { copy: false });
        const baseline = runtimeView(ledger, saved.value);
        const draft = readCurrent
          ? runtimeView(ledger, ledger.readDocument(key).value)
          : undefined;
        const next = await change(draft);
        if (options.skipUnchanged && isDeepStrictEqual(baseline, next))
          return next;
        const previousTasks = baseline.tasks ?? {};
        const previousNotices = baseline.notices ?? {};
        const changedTasks = new Set(
          Object.values(next.tasks ?? {})
            .filter((task) => !isDeepStrictEqual(previousTasks[task.id], task))
            .map((task) => task.id),
        );
        for (const notice of Object.values(next.notices ?? {}))
          if (!isDeepStrictEqual(previousNotices[notice.id], notice))
            changedTasks.add(notice.taskId);
        ledger.atomic(() => {
          validateBeforeCommit?.();
          ledger.writeDocument(
            key,
            saved.revision,
            encodeRuntimeDocument(next),
          );
          projectRuntimeDocument(ledger, next, { ...options, changedTasks });
          options.beforeCommit?.(ledger, next);
        });
        return next;
      });
    },
    replace(value) {
      return this.update(() => value, false);
    },
    close() {
      return (closing ??= (async () => {
        await writing;
        if (opened) (await opened).ledger.close();
      })());
    },
  };
}
