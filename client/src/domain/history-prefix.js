export const historyProbeLimit = 12;

export function historyItemJson(value) {
  return JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
}

// 按同一页中的顺序及正文验证重叠部分。锚点之前未出现在本页的历史由失效事件保护。
export function matchHistoryPrefix(saved, page) {
  const recent = page.data.map(({ item, turnId }) => ({ ...item, turnId }));
  const last = saved.at(-1);
  if (!last) return;
  const anchor = recent.findIndex(
    ({ id, turnId }) => id === last.id && turnId === last.turnId,
  );
  if (anchor < 0) return;
  const overlap = recent.length - anchor;
  if (overlap < Math.min(saved.length, 3) || overlap > saved.length) return;
  if (Boolean(page.nextCursor) !== overlap < saved.length) return;
  for (let index = 0; index < overlap; index++)
    if (
      historyItemJson(recent[anchor + index]) !==
      historyItemJson(saved[saved.length - 1 - index])
    )
      return;
  const tail = recent.slice(0, anchor).reverse();
  // 上下文整理可能改变锚点之前的投影，首屏发现整理时重新读取全部历史。
  if (
    tail.some(
      ({ type, id }) =>
        type === "contextCompaction" || saved.some((item) => item.id === id),
    )
  )
    return;
  return tail;
}

// 已知未成功完成的轮次及其后续只用于显示，持久清单保持连续。
export function settledHistoryLength(items, timings) {
  const boundary = items.findIndex(
    (item) =>
      item.streaming ||
      item.optimistic ||
      item.status === "inProgress" ||
      ["queued", "inProgress", "interrupted", "failed"].includes(
        timings?.[item.turnId]?.status,
      ),
  );
  if (boundary < 0) return items.length;
  const turnId = items[boundary].turnId;
  return turnId ? items.findIndex((item) => item.turnId === turnId) : boundary;
}
