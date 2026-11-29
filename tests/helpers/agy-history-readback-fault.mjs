import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const {
  AGY_HISTORY_READBACK_FILE: annotation,
  AGY_HISTORY_READBACK_TITLE: title,
} = process.env;
if (!annotation || !title) throw new Error("缺少隔离回读故障的目标");
const read = fs.readFile;
const snapshot = await read(annotation);
await import("../../server/src/backends/agy/tmp_function/native-history-transaction.mjs");
console.log("FAULT 回读故障已就绪，Worker PID", process.pid);

fs.readFile = async function readWithStaleAnnotation(path, ...args) {
  const current = await read(path, ...args);
  if (path === annotation && current.toString().includes(title)) {
    fs.readFile = read;
    syncBuiltinESMExports();
    console.log("FAULT 独立回读返回旧 annotation 快照");
    return snapshot;
  }
  return current;
};
syncBuiltinESMExports();
