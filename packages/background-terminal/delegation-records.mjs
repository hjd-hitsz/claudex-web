import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { codexSecretaryStatus } from "./secretary-history-policy.mjs";
import { readExecutionDocument } from "./delegation-documents.mjs";

export const delegationRecordsPath = (directory) =>
  join(directory, "delegation-records.json");

async function readOptional(path) {
  return readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export function createBackgroundSecretaryLookup(directory) {
  return async (threadId) => {
    const current = await readOptional(delegationRecordsPath(directory));
    if (!current) return "ordinary";
    const { modesPath, runtimeId } = JSON.parse(current);
    if (!modesPath) return "ordinary";
    const modes = await readOptional(modesPath);
    return codexSecretaryStatus(
      JSON.parse(modes || "{}"),
      modesPath,
      runtimeId,
      threadId,
    );
  };
}

function threadKey(threadId) {
  // Codex ThreadId accepts standard UUID spellings and serializes hyphenated lowercase.
  const uuid = threadId.replace(/^urn:uuid:|[-{}]/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(uuid) ? uuid : threadId;
}

export function indexExecutorThreads(path, identify, { ledgerPath } = {}) {
  let revision;
  let ids = new Set();
  return async () => {
    const document = await readExecutionDocument(ledgerPath, path);
    let file;
    try {
      if (!document) file = await stat(path, { bigint: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      revision = undefined;
      return new Set();
    }
    const next = document
      ? "document:" + document.revision
      : `${file.dev}:${file.ino}:${file.mtimeNs}`;
    if (revision !== next) {
      const { tasks } =
        document?.data ?? JSON.parse(await readFile(path, "utf8"));
      ids = new Set(
        Object.values(tasks || {})
          .map(identify)
          .filter(Boolean),
      );
      revision = next;
    }
    return ids;
  };
}

export function createResearchThreadLookup({ paths, runtimeId, ledgerPath }) {
  const readers = paths.map((path) =>
    indexExecutorThreads(
      path,
      ({ target, scope, executor }) =>
        target === "codex" &&
        scope === "research" &&
        executor?.runtimeId === runtimeId &&
        typeof executor?.threadId === "string"
          ? threadKey(executor.threadId)
          : undefined,
      { ledgerPath },
    ),
  );
  return async (threadId) => {
    if (typeof threadId !== "string" || !threadId) return false;
    const results = await Promise.all(readers.map((read) => read()));
    return results.some((ids) => ids.has(threadKey(threadId)));
  };
}

export function createBackgroundResearchLookup(directory) {
  let binding;
  let isResearchThread;
  return async (threadId) => {
    const current = await readOptional(delegationRecordsPath(directory));
    if (!current) return false;
    if (binding !== current) {
      isResearchThread = createResearchThreadLookup(JSON.parse(current));
      binding = current;
    }
    return isResearchThread(threadId);
  };
}
