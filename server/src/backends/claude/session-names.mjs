import { watch } from "node:fs";
import { basename, dirname } from "node:path";
import {
  claudeDisplayName,
  isFirstPromptFork,
  plainName,
} from "./title-projection.mjs";

export { claudeDisplayName } from "./title-projection.mjs";

function nativeId(session) {
  return session.nativeSessionId || session.id;
}

function hasTranscript(session) {
  return session?.initialized && !session.deleted && !session.agentId;
}

function nativeOptions(session) {
  return { dir: session.historySearchAll ? undefined : session.cwd };
}

function ignoredTitle(session) {
  return (
    session?.nativeForkTitle ||
    (session?.nameSource === "generated" ? session.name : undefined)
  );
}

function nameFromMetadata(info, session) {
  const { customTitle, firstPrompt, generatedTitle } = info;
  if (
    customTitle &&
    customTitle !== ignoredTitle(session) &&
    !isFirstPromptFork(customTitle, firstPrompt)
  )
    return plainName(customTitle);
  return plainName(generatedTitle);
}

function priorNativeIds(session) {
  return [
    ...new Set([...(session.nativeAliases || []).toReversed(), session.id]),
  ].filter((id) => id !== nativeId(session));
}

function nativeName(session, info, prior) {
  if (
    !info ||
    !hasTranscript(session) ||
    nativeId(session) !== info.sessionId ||
    session.nameSource === "manual"
  )
    return session;
  const generated =
    nameFromMetadata(info, session) ||
    priorNativeIds(session)
      .map((id) => prior.get(id))
      .filter(Boolean)
      .map((entry) => nameFromMetadata(entry))
      .find(Boolean);
  if (!generated) {
    if (session.nameSource === "native")
      return { ...session, name: undefined, nameSource: "prompt" };
    return session;
  }
  if (generated === session.name && session.nameSource === "native")
    return session;
  return {
    ...session,
    name: generated,
    nameSource: "native",
    nameFormat: "plain",
    titleInput: undefined,
    nativeNamePending: undefined,
  };
}

export function createClaudeSessionNames({ storage, readSession, notify }) {
  const observers = new Map();
  const writes = new Map();
  let closed = false;

  async function commit(change) {
    let updates;
    const data = await storage.update((current) => {
      updates = new Map();
      const entries = change(current.sessions);
      if (!entries.length) return current;
      for (const [id, next] of entries)
        if (
          current.sessions[id] &&
          claudeDisplayName(current.sessions[id]) !== claudeDisplayName(next)
        )
          updates.set(id, claudeDisplayName(next));
      return {
        ...current,
        sessions: { ...current.sessions, ...Object.fromEntries(entries) },
      };
    });
    for (const [threadId, threadName] of updates)
      notify("thread/name/updated", { threadId, threadName });
    return data;
  }

  async function syncManual(threadId) {
    const operation = (writes.get(threadId) || Promise.resolve())
      .then(async () => {
        const session = (await storage.read()).sessions[threadId];
        if (!hasTranscript(session) || session.nameSource !== "manual") return;
        const id = nativeId(session);
        const options = nativeOptions(session);
        const info = await readSession("getSessionInfo", id, options);
        if (info?.customTitle !== session.name)
          await readSession("renameSession", id, session.name, options);
        if (session.nativeNamePending)
          await commit((sessions) => {
            const current = sessions[threadId];
            return current &&
              nativeId(current) === id &&
              current.name === session.name
              ? [[threadId, { ...current, nativeNamePending: undefined }]]
              : [];
          });
      })
      .catch((error) => {
        console.error("同步 Claude 手动标题失败", error.message);
      });
    writes.set(threadId, operation);
    await operation;
    if (writes.get(threadId) === operation) writes.delete(threadId);
  }

  async function rename(threadId, name, isRunning) {
    await commit((sessions) => {
      const session = sessions[threadId];
      if (!session || session.deleted) throw new Error("对话不存在");
      return [
        [
          threadId,
          {
            ...session,
            name,
            nameSource: "manual",
            nameFormat: "plain",
            nativeNamePending: true,
            titleInput: undefined,
          },
        ],
      ];
    });
    if (!isRunning()) await syncManual(threadId);
  }

  async function refresh(session) {
    if (!hasTranscript(session) || session.nameSource === "manual")
      return session;
    const info = await readSession(
      "getSessionInfo",
      nativeId(session),
      nativeOptions(session),
      ignoredTitle(session),
    );
    return (await project(session, info)).sessions[session.id] ?? session;
  }

  async function syncPending(isRunning) {
    for (const session of Object.values((await storage.read()).sessions)) {
      if (session.nativeNamePending && !isRunning(session.id))
        await syncManual(session.id);
    }
  }

  async function project(session, info) {
    const prior = new Map();
    if (info && !nameFromMetadata(info, session)) {
      for (const id of priorNativeIds(session)) {
        const entry = await readSession(
          "getSessionInfo",
          id,
          nativeOptions(session),
        );
        if (entry) prior.set(id, entry);
        if (entry && nameFromMetadata(entry)) break;
      }
    }
    return commit((sessions) => {
      const threadId = session.id;
      const current = sessions[threadId];
      const next = nativeName(current, info, prior);
      return next === current ? [] : [[threadId, next]];
    });
  }

  async function catalogue() {
    const data = await storage.read();
    const ignored = Object.fromEntries(
      Object.values(data.sessions)
        .filter((session) => ignoredTitle(session))
        .map((session) => [nativeId(session), ignoredTitle(session)]),
    );
    const native = await readSession("listSessions", {}, ignored);
    const nativeById = new Map(native.map((info) => [info.sessionId, info]));
    function changes(sessions) {
      const aliases = new Set();
      const entries = [];
      for (const session of Object.values(sessions)) {
        const id = nativeId(session);
        for (const alias of [id, session.id, ...(session.nativeAliases || [])])
          aliases.add(alias);
        const updated = nativeName(session, nativeById.get(id), nativeById);
        if (updated !== session) entries.push([session.id, updated]);
      }
      for (const info of native) {
        if (aliases.has(info.sessionId)) continue;
        const title = nameFromMetadata(info);
        entries.push([
          info.sessionId,
          {
            id: info.sessionId,
            name: title || undefined,
            nameSource: title ? "native" : "prompt",
            nameFormat: "plain",
            cwd: info.cwd,
            createdAt: (info.createdAt || info.lastModified) / 1000,
            updatedAt: info.lastModified / 1000,
            initialized: true,
            turns: {},
            queue: [],
          },
        ]);
      }
      return entries;
    }
    return changes(data.sessions).length ? commit(changes) : data;
  }

  function observe(threadId, { session_id: id, transcript_path: path }) {
    if (closed || !path || observers.has(threadId)) return;
    const filename = basename(path);
    if (filename !== `${id}.jsonl`) return;
    let watcher, timer, deadline;
    let active = true;
    let reading = false;
    let changed = false;
    const stop = () => {
      if (!active) return;
      active = false;
      watcher?.close();
      clearTimeout(timer);
      clearTimeout(deadline);
      observers.delete(threadId);
    };
    const fail = (error) => {
      stop();
      console.error("读取 Claude 原生标题失败", error.message);
    };
    async function refresh() {
      if (reading || !active) return;
      reading = true;
      try {
        do {
          changed = false;
          const session = (await storage.read()).sessions[threadId];
          if (!hasTranscript(session) || nativeId(session) !== id) {
            stop();
            return;
          }
          const info = await readSession(
            "getSessionInfo",
            id,
            nativeOptions(session),
            ignoredTitle(session),
          );
          if (!active || !info) continue;
          if (session.nameSource === "manual") {
            if (info.customTitle !== session.name) await syncManual(threadId);
          } else {
            await project(session, info);
          }
        } while (active && changed);
      } catch (error) {
        fail(error);
      } finally {
        reading = false;
      }
    }

    observers.set(threadId, { stop });
    void (async () => {
      const session = (await storage.read()).sessions[threadId];
      if (!active) return;
      if (!hasTranscript(session) || nativeId(session) !== id) {
        stop();
        return;
      }
      // Stop 时主记录已经存在，原生标题仍可能在轮次结束后写入。
      watcher = watch(dirname(path), { persistent: false }, (_event, entry) => {
        if (!active || (entry && entry !== filename)) return;
        changed = true;
        clearTimeout(timer);
        timer = setTimeout(refresh, 100);
      });
      watcher.on("error", fail);
      deadline = setTimeout(stop, 120000).unref();
      await refresh();
    })().catch(fail);
  }

  return {
    catalogue,
    observe,
    refresh,
    rename,
    syncManual,
    syncPending,
    close() {
      closed = true;
      for (const observer of observers.values()) observer.stop();
    },
  };
}
