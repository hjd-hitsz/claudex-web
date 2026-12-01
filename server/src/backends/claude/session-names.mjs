import { watch } from "node:fs";
import { basename, dirname } from "node:path";

/** @returns {{ name?: string, nameSource?: "prompt" }} */
export function claudePromptName(session, input) {
  if (session.name) return {};
  return {
    name: input
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join(" ")
      .slice(0, 60),
    nameSource: "prompt",
  };
}

function acceptsNativeName(session) {
  return (
    session?.initialized &&
    !session.deleted &&
    !session.archived &&
    !session.forkedFromId &&
    !session.agentId &&
    (session.nameSource === "prompt" ||
      (!session.nameSource && !session.name?.trim()))
  );
}

function acceptsTitleFrom(session, id) {
  return (
    acceptsNativeName(session) && (session.nativeSessionId || session.id) === id
  );
}

function nameFromMetadata(info) {
  return typeof info?.customTitle === "string" ? info.customTitle.trim() : "";
}

function nativeName(session, info) {
  const name = nameFromMetadata(info);
  if (name && acceptsTitleFrom(session, info.sessionId))
    return { ...session, name, nameSource: "native" };
  return session;
}

export function createClaudeSessionNames({ storage, readSession, notify }) {
  const observers = new Map();
  let closed = false;

  async function commit(change) {
    let updates;
    const data = await storage.update((current) => {
      updates = new Map();
      const entries = change(current.sessions);
      if (!entries.length) return current;
      for (const [id, next] of entries)
        if (current.sessions[id] && current.sessions[id].name !== next.name)
          updates.set(id, next.name);
      return {
        ...current,
        sessions: { ...current.sessions, ...Object.fromEntries(entries) },
      };
    });
    for (const [threadId, threadName] of updates) {
      observers.get(threadId)?.stop();
      notify("thread/name/updated", { threadId, threadName });
    }
    return data;
  }

  async function catalogue() {
    const [data, native] = await Promise.all([
      storage.read(),
      readSession("listSessions", {}),
    ]);
    const nativeById = new Map(native.map((info) => [info.sessionId, info]));
    function changes(sessions) {
      const aliases = new Set();
      const entries = [];
      for (const session of Object.values(sessions)) {
        const id = session.nativeSessionId || session.id;
        for (const alias of [id, session.id, ...(session.nativeAliases || [])])
          aliases.add(alias);
        const updated = nativeName(session, nativeById.get(id));
        if (updated !== session) entries.push([session.id, updated]);
      }
      for (const info of native) {
        if (aliases.has(info.sessionId)) continue;
        entries.push([
          info.sessionId,
          {
            id: info.sessionId,
            name: info.customTitle || info.summary,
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
          if (!acceptsTitleFrom(session, id)) {
            stop();
            return;
          }
          const info = await readSession("getSessionInfo", id, {
            dir: session.historySearchAll ? undefined : session.cwd,
          });
          if (active && nameFromMetadata(info)) {
            await commit((sessions) => {
              const current = sessions[threadId];
              const next = nativeName(current, info);
              return active && next !== current ? [[threadId, next]] : [];
            });
            stop();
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
      if (!acceptsTitleFrom(session, id)) {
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
    close() {
      closed = true;
      for (const observer of observers.values()) observer.stop();
    },
  };
}
