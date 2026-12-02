import { externalId } from "./address.mjs";

export const publicStatus = (status) =>
  status === "dispatching" ? "unknown" : status;
export function threadInfo(thread, { runtimeId, threadId }) {
  return {
    runtimeId,
    threadId,
    title: thread?.title || "",
    cwd: thread?.cwd || "",
  };
}

function publicThread(thread) {
  const { title, cwd } = threadInfo(thread, thread);
  return { threadId: externalId(thread), title, cwd };
}

export function messageView({
  id,
  requestId,
  replyTo,
  from,
  to,
  body,
  acceptedAt,
  status,
  receipt,
}) {
  return {
    messageId: id,
    requestId,
    replyTo,
    from: publicThread(from),
    to: publicThread(to),
    body,
    acceptedAt,
    status: publicStatus(status),
    receipt,
  };
}
