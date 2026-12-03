const decode = (data) =>
  Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0));

export function createTerminalReplay({ read, write, reset, report }) {
  let offset = 0;
  let target = 0;
  let reading = false;
  let revision = 0;
  let closed = false;

  async function catchUp(length) {
    target = Math.max(target, length);
    if (reading || offset >= target || closed) return;
    reading = true;
    const current = revision;
    try {
      while (offset < target) {
        const page = await read(offset);
        if (closed || current !== revision) return;
        const bytes = decode(page.dataBase64);
        if (!bytes.length || page.nextOffset !== offset + bytes.length)
          throw new Error("终端输出恢复位置无效");
        write(bytes);
        offset = page.nextOffset;
      }
    } catch (error) {
      if (!closed && current === revision) report(error);
    } finally {
      if (current === revision) reading = false;
    }
  }

  return {
    snapshot({ buffer, outputBytes }) {
      if (Number.isSafeInteger(outputBytes)) {
        void catchUp(outputBytes);
      } else {
        revision++;
        reading = false;
        target = offset = 0;
        reset();
        if (buffer) write(buffer);
      }
    },
    delta({ deltaBase64, offset: start }) {
      const bytes = decode(deltaBase64);
      if (!Number.isSafeInteger(start)) {
        write(bytes);
      } else if (!reading && start === offset) {
        write(bytes);
        offset += bytes.length;
      } else {
        void catchUp(start + bytes.length);
      }
    },
    close() {
      closed = true;
    },
  };
}
