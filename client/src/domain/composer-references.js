export function referenceThreads(threads, currentId, query) {
  const q = query.toLowerCase();
  return threads.filter(
    (thread) =>
      thread.id !== currentId &&
      `${thread.name || thread.title || thread.preview || ""} ${thread.id} ${thread.threadId || ""} ${thread.cwd || ""}`
        .toLowerCase()
        .includes(q),
  );
}
