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
  if (!thread?.runtimeId || !thread.threadId)
    return { threadId: null, title: thread?.title || "执行服务", cwd: "" };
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
  dimensions,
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
    ...(dimensions && { dimensions }),
  };
}
