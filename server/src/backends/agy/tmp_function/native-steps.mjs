// 工具结果和整理检查点缺少 ACP 事件时，共用原生 steps 格式探测。
// 隔离 agy 1.5.18 会话的步骤证据及切换条件见 docs/future_plan.md#缺口登记。
import { DatabaseSync } from "node:sqlite";
import { nativePath } from "./native-history-index.mjs";
import {
  nativeHistoryId,
  nativeHistoryRoot,
} from "./native-history-transaction.mjs";

export function withNativeSteps(directory, id, columns, read) {
  if (!nativeHistoryId.test(id)) return;
  const filename = id + ".db";
  const live = nativePath(directory, "conversations/" + filename);
  const archive = nativePath(
    directory,
    nativeHistoryRoot + "/archived/" + filename,
  );
  if (live && archive) throw new Error("原生会话同时存在于历史和归档目录");
  const path = live ?? archive;
  if (!path) return;
  const relative =
    (live ? "conversations/" : nativeHistoryRoot + "/archived/") + filename;
  for (const suffix of ["-wal", "-shm", "-journal"])
    nativePath(directory, relative + suffix);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const actual = new Set(
      db
        .prepare("PRAGMA table_info(steps)")
        .all()
        .map(({ name }) => name),
    );
    const missing = columns.filter((column) => !actual.has(column));
    if (missing.length) throw new Error("steps 缺少列：" + missing.join("、"));
    return read(db);
  } finally {
    db.close();
  }
}

export function nativeStepsFailure(error) {
  const sqlite = error.errcode & 255;
  if (sqlite === 5 || sqlite === 6)
    return {
      status: "busy",
      error: "原生会话数据库忙（SQLITE_BUSY），请稍后重试",
    };
  return {
    status: "incompatible",
    error: "原生步骤格式无法读取：" + error.message,
  };
}
