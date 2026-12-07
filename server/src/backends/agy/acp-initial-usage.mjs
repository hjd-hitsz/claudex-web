// Resume may publish its initial usage after the response. A submitted prompt
// ends this initialization phase so later usage retains native execution leases.
export function consumeInitialAcpUsage(entry, activity, update) {
  if (update.sessionUpdate !== "usage_update") return false;
  const initial =
    entry.opening ||
    (entry.initialUsagePending && !activity?.submitted) ||
    (activity && !activity.entry);
  entry.initialUsagePending = false;
  return Boolean(initial);
}
