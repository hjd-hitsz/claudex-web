import { conversationUserText } from "../../../shared/conversation-reference-context.mjs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { externalId } from "./address.mjs";
import { readPromptSections } from "../prompts.mjs";

export const readThreadTool = {
  name: "read_thread",
  description: readPromptSections("references/message-context.md")(
    "readThreadTool",
  ),
  inputSchema: {
    type: "object",
    properties: {
      threadId: { type: "string", minLength: 1 },
      cursor: { type: "string", minLength: 1, maxLength: 8192 },
      turnLimit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
    },
    required: ["threadId"],
    additionalProperties: false,
  },
};

function cursorSignature(key, address, limit, cursor) {
  return createHmac("sha256", key)
    .update(JSON.stringify([address, limit, cursor]))
    .digest("base64url");
}

function readCursor(key, address, limit, cursor) {
  if (!cursor) return undefined;
  const [encoded, signature, extra] = cursor.split(".");
  const native = Buffer.from(encoded, "base64url").toString("utf8");
  const expected = cursorSignature(key, address, limit, native);
  if (
    extra !== undefined ||
    !signature ||
    Buffer.byteLength(signature) !== expected.length ||
    !timingSafeEqual(Buffer.from(signature, "utf8"), Buffer.from(expected))
  )
    throw new Error("会话历史游标与当前查询不匹配");
  return native;
}

function visibleItem(item) {
  const { id, type, turnId } = item;
  const identity = {
    ...(id !== undefined && { id }),
    ...(turnId !== undefined && { turnId }),
    type,
  };
  if (type === "userMessage")
    return [
      {
        ...identity,
        content: (item.content || [])
          .filter(conversationUserText)
          .map(({ text }) => ({ type: "text", text })),
      },
    ];
  if (type === "agentMessage" && typeof item.text === "string")
    return [{ ...identity, text: item.text }];
  if (type === "peerMessage" && typeof item.body === "string")
    return [
      {
        ...identity,
        body: item.body,
        from: item.from,
        messageId: item.messageId,
        replyTo: item.replyTo,
      },
    ];
  return [];
}

export async function readConversation(
  directory,
  actor,
  args,
  key,
  project = (page) => page,
) {
  const address = directory.address(args.threadId, actor.runtimeId);
  const threadId = externalId(address);
  const limit = args.turnLimit ?? 10;
  const cursor = readCursor(key, threadId, limit, args.cursor);
  const { entry, adapter, thread } = await directory.read(address);
  const page = await (adapter.readHistory ?? entry.readHistory)({
    threadId: address.threadId,
    limit,
    sortDirection: "desc",
    itemsView: "full",
    ...(cursor && { cursor }),
  });
  directory.assertCurrent(address, entry, adapter);
  const next = page.nextCursor;
  return {
    threadId,
    title: thread.title || "",
    cwd: thread.cwd,
    turns: project(page.data, address)
      .toReversed()
      .map(({ id, status, items }) => ({
        id,
        status,
        items: items.flatMap(visibleItem),
      })),
    nextCursor: next
      ? Buffer.from(next).toString("base64url") +
        "." +
        cursorSignature(key, threadId, limit, next)
      : null,
  };
}
