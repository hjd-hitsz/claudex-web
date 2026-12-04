// @ts-check
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";

/** @param {string} path @param {number | null | undefined} offset
 * @param {{ identity?: unknown, revision?: unknown } | undefined} [previous]
 */
export async function readTaskLog(path, offset, limit = 32768, previous) {
  const file = await open(path, "r");
  try {
    const info = await file.stat({ bigint: true });
    const size = Number(info.size);
    const identity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
    let revision = `${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    if (previous) {
      // 同长度改写可能落在同一个文件系统时钟刻度内，核对当前可见日志尾部。
      const tail = Buffer.alloc(Math.min(size, limit));
      const { bytesRead } = await file.read(
        tail,
        0,
        tail.length,
        size - tail.length,
      );
      revision +=
        ":" +
        createHash("sha256").update(tail.subarray(0, bytesRead)).digest("hex");
    }
    const reset = Boolean(
      previous &&
      ((previous.identity && previous.identity !== identity) ||
        (offset != null &&
          (offset > size ||
            (offset === size &&
              previous.revision &&
              previous.revision !== revision)))),
    );
    if (reset) offset = undefined;
    const start = Math.min(offset ?? Math.max(0, size - limit), size);
    const bytes = Buffer.alloc(Math.min(limit + 4, size - start));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
    let end = Math.min(limit, bytesRead);
    let begin = 0;
    // 每一页从完整 UTF-8 字符边界开始。
    if (end < bytesRead) while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    if (start > 0)
      while (begin < end && (bytes[begin] & 0xc0) === 0x80) begin++;
    return {
      output: bytes.subarray(begin, end).toString("utf8"),
      offset: start + begin,
      nextOffset: start + end,
      bytes: size,
      ...(previous && { logIdentity: identity, logRevision: revision, reset }),
    };
  } finally {
    await file.close();
  }
}
