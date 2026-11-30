import type { NativeEvent } from "./native-protocol.d.mts";

export function createNativeTerminalRetention(
  hasTerminal: (threadId: string) => Promise<boolean>,
  onSettled: () => void,
) {
  const threads = new Map<string, Set<string>>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (!threads.size || timer) return;
    const cycle = setTimeout(async () => {
      const results = await Promise.allSettled(
        [...threads].map(async ([id, items]) => ({
          id,
          items,
          running: await hasTerminal(id),
        })),
      );
      if (timer !== cycle) return;
      timer = undefined;
      let settled = false;
      for (const result of results) {
        if (result.status === "rejected") continue;
        const { id, items, running } = result.value;
        if (!running && threads.get(id) === items) {
          threads.delete(id);
          settled = true;
        }
      }
      if (settled) onSettled();
      schedule();
    }, 2500);
    timer = cycle.unref();
  }

  return {
    track(threadId: string, itemId: string) {
      threads.set(
        threadId,
        new Set([...(threads.get(threadId) ?? []), itemId]),
      );
      schedule();
    },
    event({ method, params }: NativeEvent) {
      const { threadId, item } = params ?? {};
      if (!threadId || !threads.has(threadId)) return;
      if (method === "item/completed" && item) {
        const items = threads.get(threadId)!;
        if (!items.has(item.id)) return;
        const remaining = new Set(items);
        remaining.delete(item.id);
        if (remaining.size) threads.set(threadId, remaining);
        else {
          threads.delete(threadId);
          onSettled();
        }
      } else if (
        ["thread/closed", "thread/deleted", "thread/archived"].includes(method)
      ) {
        threads.delete(threadId);
      }
    },
    held: (threadId: string) => threads.has(threadId),
    clear() {
      threads.clear();
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
