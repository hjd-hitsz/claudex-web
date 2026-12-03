import {
  archivedReferenceReason,
  formatReferenceContext,
  formatReferenceInstructions,
  conversationUserText,
  readReferenceContext,
} from "../../../shared/conversation-reference-context.mjs";
import { readPromptSections } from "../prompts.mjs";

const prompt = readPromptSections("references/message-context.md");
const guidance = [prompt("savedThread"), prompt("snapshotReadThread")].join(
  "\n",
);
const maxReferences = 8;
const pageSize = 5;
const maxPages = 2;
const maxContextBytes = 32 * 1024;
const isThreadMention = ({ type, path }) =>
  type === "mention" &&
  typeof path === "string" &&
  path.startsWith("thread://");

function visibleText(item) {
  if (item.type === "agentMessage") return ["助手", item.text];
  if (item.type === "peerMessage") return ["来信", item.body];
  if (item.type === "userMessage") {
    const text = (item.content || [])
      .filter(conversationUserText)
      .map(({ text }) => text)
      .join("\n");
    return ["用户", text];
  }
  return [];
}

const jsonStringBytes = (value) => Buffer.byteLength(JSON.stringify(value)) - 2;

function latestText(label, text, budget) {
  const suffix = (count) =>
    text
      .slice(-count)
      .replace(/^[\uDC00-\uDFFF]/, "")
      .toWellFormed();
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    const excerpt = label + "：…\n" + suffix(count);
    if (jsonStringBytes(excerpt) <= budget) low = count;
    else high = count - 1;
  }
  return low ? label + "：…\n" + suffix(low) : "";
}

async function snapshot(readHistory, reference, budget) {
  let cursor;
  let body = "";
  for (let i = 0; i < maxPages; i++) {
    const page = await readHistory({
      threadId: reference.threadId,
      cursor,
      turnLimit: pageSize,
    });
    for (const turn of page.turns.toReversed()) {
      for (const item of turn.items.toReversed()) {
        const [label, text] = visibleText(item);
        if (typeof text !== "string" || !text.trim()) continue;
        const next = label + "：" + text + (body ? "\n\n" + body : "");
        if (jsonStringBytes(next) > budget)
          return {
            ...reference,
            body: body || latestText(label, text, budget),
            truncated: true,
          };
        body = next;
      }
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return { ...reference, body, truncated: Boolean(cursor) };
}

export async function applyReferenceInput(
  conversations,
  backendId,
  method,
  params,
) {
  if (
    !conversations ||
    !["turn/start", "turn/steer"].includes(method) ||
    !Array.isArray(params.input)
  )
    return params;
  const mentions = params.input.filter(isThreadMention);
  if (!mentions.length) return params;
  const requested = [
    ...new Map(
      mentions.map(({ path, name }) => [
        path.slice(9),
        { threadId: path.slice(9), name },
      ]),
    ).values(),
  ];
  if (requested.length > maxReferences)
    throw new Error(`每条消息最多引用 ${maxReferences} 个会话地址`);

  const resolved = new Map();
  const read = async (name, action) => {
    try {
      return await action();
    } catch (error) {
      throw new Error(`会话引用「${name}」读取失败：${error.message}`, {
        cause: error,
      });
    }
  };
  for (const { threadId, name } of requested) {
    if (Buffer.byteLength(threadId) > 4096) throw new Error("会话引用地址过长");
    const displayName = String(name || threadId).toWellFormed();
    const target = await read(displayName, async () => {
      const thread = await conversations.resolve(threadId);
      if (thread.archived) throw new Error(archivedReferenceReason);
      return thread;
    });
    const entry = resolved.get(target.threadId) || {
      threadId: target.threadId,
      name: displayName,
      aliases: [],
      body: "",
      truncated: false,
    };
    if (threadId !== target.threadId) entry.aliases.push(threadId);
    resolved.set(target.threadId, entry);
  }
  // The inline model context has a byte budget. Errors still identify the full reference.
  const references = [...resolved.values()].map((reference) => ({
    ...reference,
    name: reference.name.slice(0, 256).toWellFormed(),
  }));
  const available =
    maxContextBytes -
    Buffer.byteLength(formatReferenceContext(references, guidance));
  if (available < 0) throw new Error("会话引用清单超出大小限制");
  const budget = Math.floor(available / references.length);
  const saved = await Promise.all(
    references.map((reference) =>
      read(resolved.get(reference.threadId).name, () =>
        snapshot(conversations.readHistory, reference, budget),
      ),
    ),
  );
  const obsolete = formatReferenceInstructions(
    requested,
    prompt("legacyReadThread"),
  );
  const input = params.input.filter((item) => {
    if (isThreadMention(item)) return backendId === "codex";
    if (item.type !== "text") return true;
    return item.text !== obsolete && !readReferenceContext(item.text);
  });
  input.push({
    type: "text",
    text: formatReferenceContext(saved, guidance),
    text_elements: [],
  });
  return { ...params, input };
}
