// ACP 缺口：请求外自动执行仅发布增量，缺少独立轮次边界。
// 探测证据：AGY 1.5.25 在 metadata/12 保存 run ID，步骤 101 的
// payload/114 保存 SYSTEM_MESSAGE；隔离复验见
// tests/integration/agy-native-execution.mjs。
// 切换条件：ACP 发布可核对的执行身份、来源与终态事件；
// 跟踪见 docs/future_plan.md「请求外自动执行边界」。
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withNativeSteps, nativeStepsFailure } from "./native-steps.mjs";
import { nativePath } from "./native-history-index.mjs";

export function nativeFields(bytes) {
  const fields = new Map();
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 53 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("无效的原生 Protobuf 字段");
  };
  while (offset < (bytes?.length || 0)) {
    const tag = varint(),
      field = Math.floor(tag / 8),
      wire = tag % 8;
    if (!field) throw new Error("缺少原生字段编号");
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const size = varint();
      value = bytes.subarray(offset, offset + size);
      offset += size;
    } else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else throw new Error("未知的原生字段编码");
    if (offset > bytes.length) throw new Error("原生字段越界");
    fields.set(field, value);
  }
  return fields;
}
const nested = (fields, key) => nativeFields(fields.get(key));
const text = (fields, key) => {
  const bytes = fields.get(key);
  return bytes instanceof Uint8Array
    ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    : "";
};
const timestamp = (fields, key) => {
  const value = nested(fields, key);
  return (value.get(1) || 0) + (value.get(2) || 0) / 1e9;
};
export function decodeExecutionStep(row) {
  if (row.step_format !== 0) throw new Error("不支持的原生步骤编码");
  const meta = nativeFields(row.metadata),
    payload = nativeFields(row.step_payload);
  const trajectory = nested(meta, 20),
    call = nested(meta, 4);
  const message = nested(payload, 114),
    model = nested(payload, 20);
  const task = nativeFields(row.task_details);
  return {
    inputText: text(nested(payload, 19), 2),
    index: row.idx,
    type: row.step_type,
    status: row.status,
    runId: text(meta, 12),
    trajectoryId: text(trajectory, 1),
    nativeId: text(trajectory, 4),
    startedAt: timestamp(meta, 1),
    completedAt: timestamp(meta, 8),
    callId: text(call, 1),
    tool: text(call, 2),
    arguments: text(call, 3) ? JSON.parse(text(call, 3)) : undefined,
    taskId: text(task, 1),
    logPath: text(task, 2),
    message: text(message, 1),
    source: text(message, 3),
    text: text(model, 1),
    hasCalls: model.has(7),
  };
}
export function readNativeExecution(nativeId, home = homedir()) {
  const directory = join(home, ".gemini", "antigravity-cli");
  try {
    const steps = withNativeSteps(
      directory,
      nativeId,
      [
        "idx",
        "step_type",
        "status",
        "step_format",
        "metadata",
        "step_payload",
        "task_details",
      ],
      (db) =>
        db
          .prepare("SELECT * FROM steps ORDER BY idx")
          .all()
          .map(decodeExecutionStep),
    );
    if (!steps) return { status: "syncing", error: "等待原生执行记录" };
    const path = nativePath(directory, "conversation_summaries.db");
    let summary;
    if (path) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        summary = db
          .prepare(
            "SELECT status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ?",
          )
          .get(nativeId);
      } finally {
        db.close();
      }
    }
    return {
      status: "ready",
      steps,
      idle: summary?.status === "CASCADE_RUN_STATUS_IDLE",
      fullyIdle: summary?.not_fully_idle === 0,
    };
  } catch (error) {
    return nativeStepsFailure(error);
  }
}
