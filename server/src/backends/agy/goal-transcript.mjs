import { openSync, closeSync, readSync, statSync } from "node:fs";

const caches = new Map();
export const goalReadMetrics = { bytes: 0, scans: 0, indexQueries: 0 };
export const fileVersion = (path) => {
  try {
    const s = statSync(path, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  } catch {
    return "missing";
  }
};

// Native JSONL is append-only in normal execution. A replaced/truncated file or
// changed EOF anchor invalidates the cursor and causes a full evidence replay.
export function goalTranscript(path) {
  const version = fileVersion(path);
  let prior = caches.get(path);
  if (prior?.version === version) return prior;
  const fd = openSync(path, "r");
  try {
    const s = statSync(path),
      size = s.size;
    const bytes = (start, length) => {
      const buffer = Buffer.alloc(length);
      const count = readSync(fd, buffer, 0, length, start);
      goalReadMetrics.bytes += count;
      return buffer.subarray(0, count);
    };
    if (
      prior &&
      (prior.ino !== s.ino ||
        size < prior.offset ||
        !bytes(
          Math.max(0, prior.offset - prior.anchor.length),
          prior.anchor.length,
        ).equals(prior.anchor))
    )
      prior = null;
    const offset = prior?.offset ?? 0;
    const raw = bytes(offset, size - offset);
    const last = raw.lastIndexOf(10);
    // Incomplete final lines are retried after the next native append.
    const complete = last < 0 ? Buffer.alloc(0) : raw.subarray(0, last + 1);
    const rows = [...(prior?.committedRows ?? [])];
    for (const line of complete.toString("utf8").split("\n"))
      if (line.trim()) rows.push(JSON.parse(line));
    const nextOffset = offset + complete.length;
    const committedRows = [...rows];
    const tail = raw.subarray(complete.length).toString("utf8");
    if (tail.trim()) rows.push(JSON.parse(tail));
    const result = {
      version,
      ino: s.ino,
      rows,
      committedRows,
      offset: nextOffset,
      anchor: bytes(Math.max(0, nextOffset - 64), Math.min(64, nextOffset)),
    };
    goalReadMetrics.scans++;
    caches.delete(path);
    caches.set(path, result);
    if (caches.size > 256) caches.delete(caches.keys().next().value);
    return result;
  } finally {
    closeSync(fd);
  }
}
