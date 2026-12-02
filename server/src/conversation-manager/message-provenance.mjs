import { externalId, sameAddress } from "./address.mjs";

const headerId = /^Claudex thread_chat message ([0-9a-f-]{8,36})\n/i;
const boundary = "\nMessage body:\n";

export function projectMessageSources(value, recipient, store, turnId) {
  if (Array.isArray(value))
    return value.map((entry) =>
      projectMessageSources(entry, recipient, store, turnId),
    );
  if (!value || typeof value !== "object") return value;
  if (
    value.type === "peerMessage" ||
    value.type === "userMessage" ||
    value.type === "functionCallOutput"
  ) {
    return restoreSource(value, recipient, store, value.turnId || turnId);
  }
  const projected = { ...value };
  for (const field of ["thread", "turn", "turns", "item", "items", "data"])
    if (value[field])
      projected[field] = projectMessageSources(
        value[field],
        recipient,
        store,
        value.items ? value.id : value.turnId || turnId,
      );
  return projected;
}

function restoreSource(item, recipient, store, turnId) {
  const peer = item.type === "peerMessage";
  if (
    peer &&
    item.from.conversationId &&
    item.recipientConversationId === externalId(recipient)
  )
    return item;
  if (
    peer &&
    !item.recipientConversationId &&
    /^[a-f0-9]{32}$/.test(item.from.runtimeId)
  )
    return {
      ...item,
      from: { ...item.from, conversationId: externalId(item.from) },
    };
  const text =
    item.output ?? (item.content?.length === 1 && item.content[0]?.text);
  const id = peer
    ? item.messageId
    : typeof text === "string" && headerId.exec(text)?.[1];
  if (!id) return item;
  const index = typeof text === "string" ? text.indexOf(boundary) : -1;
  const body = peer
    ? item.body
    : index >= 0 && text.slice(index + boundary.length);
  const receipt =
    turnId && item.id && store.delivery(recipient, turnId, item.id);
  const byId = store.get(id);
  const matches = (record) =>
    record && sameAddress(recipient, record.to) && record.body === body;
  const trustedId = peer || item.id === id || receipt?.id === id;
  const record =
    (trustedId && matches(byId) ? byId : null) ||
    (matches(receipt) && receipt.id.startsWith(id) ? receipt : null);
  if (!record) {
    if (!peer || !item.from.conversationId) return item;
    const { conversationId, ...from } = item.from;
    return { ...item, from };
  }
  return {
    ...item,
    type: "peerMessage",
    messageId: record.id,
    from: { ...record.from, conversationId: externalId(record.from) },
    replyTo: record.replyTo,
    body: record.body,
  };
}
