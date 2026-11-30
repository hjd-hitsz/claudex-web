import { backgroundNoticeKeys } from "../domain/background-results.js";

export function createBackgroundHistoryReader({
  get,
  rpc,
  records,
  opening,
  historyRevision,
  getConnectionRevision,
  loadHistory,
}) {
  return async function refreshBackgroundResults(threadId, noticeKeys) {
    if (get().current?.id !== threadId) return [];
    const epoch = opening();
    const history = historyRevision();
    const connection = getConnectionRevision();
    const current = () =>
      epoch === opening() &&
      history === historyRevision() &&
      connection === getConnectionRevision() &&
      get().connected &&
      get().current?.id === threadId;
    const state = get();
    const timings = state.turnTimings[threadId] ?? {};
    const statuses = new Map(
      (state.turns[threadId] ?? []).map((turn) => [turn.id, turn.status]),
    );
    const present = new Set(
      state.items
        .filter((item) =>
          ["completed", "failed", "interrupted"].includes(
            timings[item.turnId]?.status ?? statuses.get(item.turnId),
          ),
        )
        .flatMap(backgroundNoticeKeys),
    );
    const missing = new Set(noticeKeys.filter((id) => !present.has(id)));
    if (!missing.size) return noticeKeys;
    const page = await rpc("thread/turns/list", {
      threadId,
      itemsView: "full",
      limit: 10,
    });
    if (!current()) return [];
    const finishedTurns = page.data.filter(
      (turn) =>
        turn.status !== "inProgress" &&
        (turn.items || []).some((item) =>
          backgroundNoticeKeys(item).some((id) => missing.has(id)),
        ),
    );
    if (finishedTurns.length) {
      await loadHistory(epoch);
      if (!current()) return [];
      records.recordTurnTimings(threadId, finishedTurns);
    }
    const finished = finishedTurns.flatMap((turn) =>
      (turn.items || []).flatMap(backgroundNoticeKeys),
    );
    return noticeKeys.filter((id) => present.has(id) || finished.includes(id));
  };
}
