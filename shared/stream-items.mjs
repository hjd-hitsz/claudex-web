const types = new Map([
  ["item/agentMessage/delta", "agentMessage"],
  ["item/plan/delta", "plan"],
  ["item/commandExecution/outputDelta", "commandExecution"],
  ["item/reasoning/summaryTextDelta", "reasoning"],
  ["item/reasoning/textDelta", "reasoning"],
]);
const streamableTypes = new Set(types.values());

export const isTextDelta = (method) => types.has(method);
export const canStreamItem = (type) => streamableTypes.has(type);

export function appendSummary(summary, index, delta, title) {
  const result = [...(summary || [])];
  const previous = result[index];
  const text =
    (typeof previous === "string" ? previous : previous?.text || "") + delta;
  const heading = title || previous?.title;
  result[index] = heading ? { title: heading, text } : text;
  return result;
}

export function applyTextDelta(item, method, params) {
  const type = types.get(method);
  const { itemId, turnId, delta, summaryIndex, summaryTitle, contentIndex } =
    params;
  if (!type || !itemId || typeof delta !== "string") return item;
  const next = { id: itemId, turnId, type, ...item };
  if (method === "item/reasoning/summaryTextDelta") {
    next.summary = appendSummary(
      item?.summary,
      summaryIndex,
      delta,
      summaryTitle,
    );
  } else if (method === "item/reasoning/textDelta") {
    const content = [...(item?.content || [])];
    content[contentIndex] = (content[contentIndex] || "") + delta;
    next.content = content;
  } else if (type === "commandExecution") {
    next.aggregatedOutput = (item?.aggregatedOutput || "") + delta;
  } else {
    next.text = (item?.text || "") + delta;
  }
  return next;
}
