import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pageBytes = 64 * 1024;

export function createTerminalHistory() {
  let directory;
  let sequence = 0;
  return {
    open() {
      directory ??= mkdtempSync(join(tmpdir(), "claudex-terminal-output-"));
      const path = join(directory, `terminal-${++sequence}.log`);
      const fd = openSync(path, "wx+", 0o600);
      let length = 0;
      let closed = false;
      return {
        get length() {
          return length;
        },
        path,
        append(bytes) {
          const offset = length;
          let written = 0;
          while (written < bytes.length) {
            const count = writeSync(fd, bytes, written, bytes.length - written);
            if (!count) throw new Error("终端记录写入未完成");
            written += count;
          }
          length += written;
          return offset;
        },
        read(offset) {
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > length)
            throw new Error("终端输出位置无效");
          const bytes = Buffer.alloc(Math.min(pageBytes, length - offset));
          const count = readSync(fd, bytes, 0, bytes.length, offset);
          return {
            dataBase64: bytes.subarray(0, count).toString("base64"),
            nextOffset: offset + count,
            outputBytes: length,
          };
        },
        close() {
          if (!closed) closeSync(fd);
          closed = true;
          rmSync(path, { force: true });
        },
      };
    },
    close() {
      if (directory) rmSync(directory, { recursive: true, force: true });
    },
  };
}
