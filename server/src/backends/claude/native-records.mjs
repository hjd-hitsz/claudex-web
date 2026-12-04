import {
  getSessionMessages,
  getSubagentMessages,
  InMemorySessionStore,
  listSubagents,
} from "@anthropic-ai/claude-agent-sdk";
import { cachedTranscripts } from "./transcript-cache.mjs";
import { isFirstPromptFork } from "./title-projection.mjs";

const importTranscripts = (sessionId, options) =>
  cachedTranscripts(sessionId, options);

export async function enrichSessionTitle(info, options, ignoredTitle) {
  if (!info) return info;
  const { sessionId, customTitle, firstPrompt } = info;
  if (
    !customTitle ||
    (customTitle !== ignoredTitle &&
      !isFirstPromptFork(customTitle, firstPrompt))
  )
    return info;
  // The SDK exposes both title kinds as customTitle, with custom-title first.
  // A legacy fork label can hide an ai-title in the same transcript.
  const { store, keys } = await importTranscripts(sessionId, options, false);
  const key = keys.find((key) => !key.subpath);
  const entries = key ? store.getEntries(key) : [];
  const generatedTitle = entries.findLast(
    (entry) => entry.type === "ai-title" && entry.sessionId === sessionId,
  )?.aiTitle;
  return { ...info, generatedTitle };
}

function requireTranscript(keys) {
  if (!keys.length)
    throw new Error("Claude 原生会话记录不存在，请刷新历史后重试");
  return keys;
}

export async function nativeTranscripts(operation, args) {
  const subagent = operation === "getSubagentMessages";
  const { store, keys } = await importTranscripts(
    args[0],
    args[subagent ? 2 : 1],
    subagent,
  );
  const selected = keys.filter((key) =>
    subagent
      ? key.subpath?.split("/").at(-1) === `agent-${args[1]}`
      : !key.subpath,
  );
  return requireTranscript(selected).map((key) => ({
    key,
    entries: store.getEntries(key),
  }));
}

function byUuid(entries) {
  return new Map(
    entries.filter((entry) => entry.uuid).map((entry) => [entry.uuid, entry]),
  );
}

function enrich(raw, messages) {
  return messages.map((message) => ({ ...raw.get(message.uuid), ...message }));
}

export async function enrichSessionMessages(operation, args, messages) {
  const transcripts = await nativeTranscripts(operation, args);
  return enrich(
    byUuid(transcripts.flatMap(({ entries }) => entries)),
    messages,
  );
}

export async function readSessionTranscript(sessionId, options) {
  const [{ key, entries }] = await nativeTranscripts("getSessionMessages", [
    sessionId,
    options,
  ]);
  return projectSessionTranscript(sessionId, options, key, entries);
}

export async function readSessionHistory(sessionId, options) {
  const { store, keys } = await importTranscripts(sessionId, options, true);
  const [main] = requireTranscript(keys.filter((key) => !key.subpath));
  const messages = await projectSessionTranscript(
    sessionId,
    options,
    main,
    store.getEntries(main),
  );
  const agentEntries = new Map();
  for (const key of keys) {
    const name = key.subpath?.split("/").at(-1);
    if (!name?.startsWith("agent-")) continue;
    const id = name.slice("agent-".length);
    if (!agentEntries.has(id)) agentEntries.set(id, []);
    for (const entry of store.getEntries(key)) agentEntries.get(id).push(entry);
  }
  const subagentOptions = { dir: options.dir, sessionStore: store };
  const agents = [];
  for (const id of await listSubagents(sessionId, subagentOptions)) {
    const records = await getSubagentMessages(sessionId, id, subagentOptions);
    agents.push([id, enrich(byUuid(agentEntries.get(id)), records)]);
  }
  return { messages, agents };
}

async function projectSessionTranscript(sessionId, options, key, entries) {
  const raw = byUuid(entries);
  const transcript = new InMemorySessionStore();
  // 展示历史沿逻辑父节点跨越整理边界，保留片段沿原位置由 SDK 投影。
  await transcript.append(
    key,
    entries.map((entry) => {
      if (
        entry.subtype !== "compact_boundary" ||
        !raw.has(entry.logicalParentUuid)
      )
        return entry;
      const { preservedSegment, preservedMessages, ...compactMetadata } =
        entry.compactMetadata || {};
      return { ...entry, parentUuid: entry.logicalParentUuid, compactMetadata };
    }),
  );
  return enrich(
    raw,
    await getSessionMessages(sessionId, {
      ...options,
      sessionStore: transcript,
    }),
  );
}

// 按 CLI 规则读取最后一条目标状态；sentinel 区分显式设置、清除及原生评估结果。
export async function readNativeGoalStatus(sessionId, options) {
  const transcripts = await nativeTranscripts("getSessionMessages", [
    sessionId,
    options,
  ]);
  const records = transcripts.flatMap(({ entries }) => entries);
  const entry = records.findLast(
    (entry) =>
      entry.type === "attachment" && entry.attachment?.type === "goal_status",
  );
  const failure =
    entry &&
    records
      .slice(records.indexOf(entry) + 1)
      .findLast(
        (record) =>
          record.type === "attachment" &&
          ["hook_non_blocking_error", "hook_error_during_execution"].includes(
            record.attachment?.type,
          ) &&
          record.attachment.hookEvent === "Stop" &&
          record.attachment.command === entry.attachment.condition,
      );
  return entry
    ? {
        ...entry.attachment,
        nativeRecordId: entry.uuid,
        nativeTimestamp: entry.timestamp,
        ...(failure && {
          evaluationError: {
            ...failure.attachment,
            nativeRecordId: failure.uuid,
            nativeTimestamp: failure.timestamp,
          },
        }),
      }
    : null;
}

export async function readSubagentTranscript(sessionId, agentId, options) {
  return projectSubagent(
    await importTranscripts(sessionId, options),
    sessionId,
    agentId,
    options,
  );
}

async function projectSubagent({ store, keys }, sessionId, agentId, options) {
  const selected = requireTranscript(
    keys.filter((key) => key.subpath?.split("/").at(-1) === "agent-" + agentId),
  );
  return enrich(
    byUuid(selected.flatMap((key) => store.getEntries(key))),
    await getSubagentMessages(sessionId, agentId, {
      ...options,
      sessionStore: store,
    }),
  );
}

export async function readSubagentHistory(sessionId, agentId, options) {
  const snapshot = await importTranscripts(sessionId, options);
  return {
    messages: await projectSubagent(snapshot, sessionId, agentId, options),
    revision: snapshot.revision,
    baseRevisions: snapshot.baseRevisions,
  };
}
