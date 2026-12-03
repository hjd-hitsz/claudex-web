import assert from "node:assert/strict";
import test from "node:test";
import { createTerminalReplay } from "../src/domain/terminal-replay.js";

const packet = (text, offset) => ({
  deltaBase64: Buffer.from(text).toString("base64"),
  offset,
});

test("终端分页回放与并发输出按字节去重，保存跨页 UTF-8", async () => {
  const data = Buffer.from("头🧪尾");
  const pages = [Promise.withResolvers(), Promise.withResolvers()];
  const offsets = [];
  const received = [];
  const view = createTerminalReplay({
    read(offset) {
      return pages[offsets.push(offset) - 1].promise;
    },
    write: (bytes) => received.push(Buffer.from(bytes)),
    reset: () => assert.fail("新协议状态无需重置终端"),
    report: assert.fail,
  });
  view.snapshot({ outputBytes: 5 });
  view.delta(packet("尾", 7));
  pages[0].resolve({
    dataBase64: data.subarray(0, 5).toString("base64"),
    nextOffset: 5,
  });
  await Promise.resolve();
  pages[1].resolve({
    dataBase64: data.subarray(5).toString("base64"),
    nextOffset: 10,
  });
  await Promise.resolve();
  view.delta(packet("尾", 7));
  view.delta(packet("下一段", 10));
  assert.deepEqual(offsets, [0, 5]);
  assert.equal(Buffer.concat(received).toString(), "头🧪尾下一段");
});

test("卸载和旧协议切换均丢弃迟到的终端历史", async () => {
  for (const fallback of [true, false]) {
    const request = Promise.withResolvers();
    const received = [];
    const replay = createTerminalReplay({
      read: () => request.promise,
      reset: () => received.push("reset"),
      write: (bytes) => received.push(bytes),
      report: assert.fail,
    });
    replay.snapshot({ outputBytes: 3 });
    if (fallback) replay.snapshot({ buffer: "old" });
    else replay.close();
    request.resolve({
      dataBase64: packet("new", 0).deltaBase64,
      nextOffset: 3,
    });
    await Promise.resolve();
    assert.deepEqual(received, fallback ? ["reset", "old"] : []);
  }
});
