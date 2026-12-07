import { titleOf } from "../domain/format.js";
import { createBrowserNotifications } from "../infrastructure/notifications.js";

const completionCheckInterval = 1500;

export function createNotifications({
  get,
  set,
  subscribe,
  navigation,
  rpc,
  browser = createBrowserNotifications(),
}) {
  let revision = 0;
  let preferenceRevision = 0;
  let pendingTarget;
  const pending = new Map();
  function discard(threadId) {
    clearTimeout(pending.get(threadId)?.timer);
    pending.delete(threadId);
  }
  function clearCompletions() {
    for (const threadId of pending.keys()) discard(threadId);
  }
  function refresh() {
    const status = browser.status();
    const previous = get().notifications;
    if (Object.keys(status).some((key) => previous?.[key] !== status[key])) {
      revision++;
      clearCompletions();
      set({ notifications: { ...status, error: "" } });
    }
  }
  async function setEnabled(enabled) {
    const request = ++preferenceRevision;
    revision++;
    clearCompletions();
    try {
      if (enabled) await browser.enable();
      else browser.disable();
      if (request === preferenceRevision) {
        refresh();
        set({ notifications: { ...browser.status(), error: "" } });
      }
    } catch (error) {
      if (request === preferenceRevision)
        set({ notifications: { ...browser.status(), error: error.message } });
    }
  }
  async function completed(threadId, turn) {
    refresh();
    const state = get();
    const status = state.notifications;
    const username = state.auth?.username;
    if (
      !state.auth?.authenticated ||
      !status.enabled ||
      status.permission !== "granted" ||
      turn.status !== "completed" ||
      !threadId ||
      !turn.id
    )
      return;
    if (pending.get(threadId)?.turnId === turn.id) return;
    discard(threadId);
    const candidate = { turnId: turn.id, username, timer: undefined };
    pending.set(threadId, candidate);
    const request = revision;
    const current = () =>
      request === revision &&
      pending.get(threadId) === candidate &&
      get().auth?.authenticated &&
      get().auth.username === username &&
      (!get().active[threadId] ||
        get().active[threadId] === turn.id ||
        get().active[threadId].startsWith("native-sync:")) &&
      browser.status().enabled &&
      browser.status().permission === "granted";
    const reportFailure = (error) => {
      if (current())
        set({
          notifications: { ...get().notifications, error: error.message },
        });
    };
    let thread =
      state.threads.find((entry) => entry.id === threadId) ||
      (state.current?.id === threadId ? state.current : null);
    try {
      if (!thread)
        thread = (await rpc("thread/read", { threadId, includeTurns: false }))
          .thread;
      if (current() && !thread?.source?.subAgent) return check();
    } catch (error) {
      reportFailure(error);
    }
    if (pending.get(threadId) === candidate) discard(threadId);

    async function check() {
      if (!current()) {
        if (pending.get(threadId) === candidate) discard(threadId);
        return;
      }
      let idle = false;
      if (get().connected) {
        try {
          const { activities, complete } = await rpc(
            "lan/conversations/activity",
          );
          if (complete === true && Array.isArray(activities)) {
            const activity = activities.find(
              (item) => item.threadId === threadId,
            );
            idle =
              get().connected &&
              !activity?.background &&
              !activity?.delegating &&
              !activity?.turnId &&
              !activity?.generating &&
              activity?.status !== "unknown";
          }
        } catch {
          // A failed read leaves the terminal state unknown until the next check.
        }
      }
      if (!current()) {
        if (pending.get(threadId) === candidate) discard(threadId);
        return;
      }
      if (!idle) {
        candidate.timer = setTimeout(check, completionCheckInterval);
        return;
      }
      try {
        await browser.show({
          key: JSON.stringify([username, threadId, turn.id]),
          title: titleOf(thread),
          threadId,
          username,
          current,
        });
      } catch (error) {
        reportFailure(error);
      } finally {
        if (pending.get(threadId) === candidate) discard(threadId);
      }
    }
  }
  function openPending() {
    if (!pendingTarget || !get().auth?.authenticated) return;
    if (get().auth.username !== pendingTarget.username) {
      pendingTarget = null;
      return;
    }
    if (!get().connected || get().booting) return;
    const { threadId } = pendingTarget;
    pendingTarget = null;
    set({ modal: null });
    navigation.openThread(threadId);
  }
  function start() {
    let active = true;
    let scheduled = false;
    const scheduleOpen = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (active) openPending();
      });
    };
    refresh();
    const unsubscribe = subscribe(() => {
      const { active, auth } = get();
      for (const [threadId, candidate] of pending)
        if (
          !auth?.authenticated ||
          auth.username !== candidate.username ||
          (active[threadId] &&
            active[threadId] !== candidate.turnId &&
            !active[threadId].startsWith("native-sync:"))
        )
          discard(threadId);
      scheduleOpen();
    });
    const unlisten = browser.listen({
      refresh,
      open: (target) => {
        pendingTarget = target;
        scheduleOpen();
      },
    });
    return () => {
      active = false;
      revision++;
      preferenceRevision++;
      pendingTarget = null;
      clearCompletions();
      unsubscribe();
      unlisten();
    };
  }
  return { completed, discard, setEnabled, start };
}
