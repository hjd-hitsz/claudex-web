import { useCallback, useLayoutEffect } from "react";

// 滚动边界穿过一行文字时，遮住该行剩余的字形，下一完整行仍在原位置显示。
function clippedLineHeight(element) {
  if (!element || element.scrollTop <= 0) return 0;
  const top = element.getBoundingClientRect().top;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let height = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent.trim()) continue;
    const bounds = node.parentElement.getBoundingClientRect();
    if (bounds.top >= top || bounds.bottom <= top) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects())
      if (rect.top < top && rect.bottom > top)
        height = Math.max(height, rect.bottom - top);
  }
  return height ? Math.ceil(height) + 1 : 0;
}

export function useAgentHistoryViewport(scroll, content, items, follow) {
  const updateBoundary = useCallback(() => {
    const element = scroll.current;
    if (element)
      element.style.setProperty(
        "--subagent-clipped-line",
        `${clippedLineHeight(element)}px`,
      );
  }, [scroll]);
  useLayoutEffect(() => {
    updateBoundary();
  }, [items, updateBoundary]);
  useLayoutEffect(() => {
    if (!scroll.current && !content.current) return;
    const observer = new ResizeObserver(() => {
      if (follow.current && scroll.current)
        scroll.current.scrollTop = scroll.current.scrollHeight;
      updateBoundary();
    });
    if (scroll.current) observer.observe(scroll.current);
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [scroll, content, follow, updateBoundary]);
  return updateBoundary;
}
