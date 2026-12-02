const snapshotPrefix = "引用会话上下文 v1\n";
export const archivedReferenceReason = "目标会话已归档，无法引用";

export function formatReferenceContext(references, guidance) {
  return snapshotPrefix + JSON.stringify({ guidance, references });
}

export function readReferenceContext(text) {
  if (typeof text !== "string" || !text.startsWith(snapshotPrefix)) return null;
  try {
    const context = JSON.parse(text.slice(snapshotPrefix.length));
    if (
      typeof context?.guidance === "string" &&
      Array.isArray(context.references) &&
      context.references.length &&
      context.references.every(
        (entry) =>
          typeof entry?.threadId === "string" &&
          typeof entry.name === "string" &&
          Array.isArray(entry.aliases) &&
          entry.aliases.every((id) => typeof id === "string") &&
          typeof entry.body === "string" &&
          typeof entry.truncated === "boolean",
      )
    )
      return context.references;
  } catch {
    return null;
  }
  return null;
}

export function legacyReferenceSnapshot(text) {
  return /^引用会话：([^\n]+)\n会话 ID：([^\n]+)\n以下为(?:选择引用|提交)时的已保存对话正文：\n/.exec(
    text || "",
  );
}

export function formatReferenceInstructions(references, guidance) {
  const threads = [
    ...new Map(
      references.map(({ threadId, name }) => [threadId, { threadId, name }]),
    ).values(),
  ];
  return "引用会话读取要求：\n" + JSON.stringify(threads) + "\n" + guidance;
}

export function conversationUserText({ type, text }) {
  return (
    type === "text" &&
    typeof text === "string" &&
    !readReferenceContext(text) &&
    !legacyReferenceSnapshot(text) &&
    !text.startsWith("引用会话读取要求：\n")
  );
}
