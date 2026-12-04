import { useLayoutEffect, useMemo, useRef, useState } from "react";

// 长历史先挂载最近的完整轮次；向上滚动时补齐更早内容并保持阅读位置。
export function useAgentHistoryWindow(items, scroll, follow) {
  const anchor = useRef(null);
  const [revision, changed] = useState(0);
  const adjustment = useRef(null);
  let start = anchor.current
    ? items.findIndex((item) => item.id === anchor.current)
    : -1;
  if (start < 0) start = Math.max(0, items.length - 16);
  while (
    start > 0 &&
    items[start].turnId &&
    items[start - 1].turnId === items[start].turnId
  )
    start--;
  anchor.current = items[start]?.id;
  const visible = useMemo(() => items.slice(start), [items, start]);
  useLayoutEffect(() => {
    if (adjustment.current && scroll.current) {
      scroll.current.scrollTop +=
        scroll.current.scrollHeight - adjustment.current;
      adjustment.current = null;
    }
  }, [revision, items.length, scroll]);
  function reveal() {
    const element = scroll.current;
    if (!element || element.scrollTop > 160 || !start) return;
    follow.current = false;
    adjustment.current = element.scrollHeight;
    anchor.current = items[Math.max(0, start - 32)].id;
    changed((value) => value + 1);
  }
  return { items: visible, reveal, earlier: start > 0 };
}
