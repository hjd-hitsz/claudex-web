// ACP 缺口：agy 1.5.18 的 tool_call_update 不携带工具结果正文，
// 分叉与编辑重放历史时无法还原工具输出；同一版本的 session/fork、
// session/rewind、session/revert 等原生操作也返回 -32601 Method not found。
// 探测证据：read_file 完成时 ACP tool_call_update 未携带结果正文，原生
// steps 表的工具记录保留同一 toolCallId 和提交给模型的输出。
// 运行时校验 steps 列及实际记录编码，保留已找到的正文与读取状态。
// 切换条件：原生分叉和回退保留工具上下文，或 ACP 事件提供完整工具结果。
// 登记见 docs/future_plan.md#缺口登记。
import { homedir } from "node:os";
import { join } from "node:path";
import { nativeStepsFailure, withNativeSteps } from "./native-steps.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true });

// agy 1.5.18 的 steps.step_payload 使用 Protobuf。只读取有界字段，
// 工具参数、权限及其余原生会话内容继续保存在原库。
function bytesAt(message, field) {
  if (message === undefined) return;
  if (!(message instanceof Uint8Array))
    throw new Error("原生步骤字段应为 Protobuf BLOB");
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < message.length; shift += 7) {
      const byte = message[offset++];
      if (shift < 53) value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("无效的 agy 原生字段");
  };
  while (offset < message.length) {
    const tag = varint();
    if (!Math.floor(tag / 8)) throw new Error("无效的 agy 原生字段编号");
    switch (tag % 8) {
      case 0:
        varint();
        break;
      case 1:
        offset += 8;
        break;
      case 2: {
        const size = varint();
        const start = offset;
        offset += size;
        if (offset > message.length) throw new Error("无效的 agy 原生字段长度");
        if (Math.floor(tag / 8) === field)
          return message.subarray(start, offset);
        break;
      }
      case 5:
        offset += 4;
        break;
      default:
        throw new Error("未知的 agy 原生字段格式");
    }
    if (offset > message.length) throw new Error("无效的 agy 原生字段长度");
  }
}

const columns = [
  "idx",
  "step_type",
  "status",
  "step_format",
  "metadata",
  "step_payload",
];
const noBody = { status: "empty", error: "原生工具记录没有正文" };
const notFound = { status: "notFound", error: "原生历史中找不到该工具结果" };
const previewSize = 4000;

export function findAgyToolResults(
  callIds,
  nativeIds,
  { home = homedir(), limit = Infinity } = {},
) {
  const results = new Map();
  const missing = new Set(callIds);
  const directory = join(home, ".gemini", "antigravity-cli");
  let failure;
  for (const id of new Set(nativeIds)) {
    if (!missing.size) break;
    try {
      withNativeSteps(directory, id, columns, (db) => {
        // Metadata field 4 identifies tool calls. The response is at 140/2/1.
        const rows = db
          .prepare(
            "SELECT metadata, step_payload, step_format FROM steps WHERE step_type = 132 AND status = 3 ORDER BY idx DESC",
          )
          .iterate();
        for (const { metadata, step_payload, step_format } of rows) {
          try {
            const call = bytesAt(metadata, 4);
            const callId = utf8.decode(bytesAt(call, 1));
            if (!callId) throw new Error("通用工具步骤缺少调用 ID");
            if (!missing.has(callId)) continue;
            if (step_format !== 0)
              throw new Error("不支持的工具步骤编码：" + step_format);
            const tool = utf8.decode(bytesAt(call, 2));
            const text = utf8.decode(
              bytesAt(bytesAt(bytesAt(step_payload ?? undefined, 140), 2), 1),
            );
            results.set(
              callId,
              text
                ? {
                    status: "available",
                    nativeId: id,
                    tool,
                    ...(text.length > limit
                      ? {
                          truncated: true,
                          text: text.slice(0, limit).toWellFormed() + "…",
                        }
                      : { text }),
                  }
                : noBody,
            );
            missing.delete(callId);
          } catch (error) {
            failure ??= nativeStepsFailure(error);
          }
          if (!missing.size) break;
        }
      });
    } catch (error) {
      const status = nativeStepsFailure(error);
      if (!failure || status.status === "busy") failure = status;
    }
  }
  for (const id of missing) results.set(id, failure ?? notFound);
  return results;
}

export function restoreAgyToolResults(
  turns,
  nativeIds,
  { home, refresh = true } = {},
) {
  const items = turns.flatMap(({ items }) =>
    items.filter(
      (item) =>
        item.type === "mcpToolCall" &&
        item.status === "completed" &&
        !item.result &&
        (refresh || !item.resultStatus),
    ),
  );
  for (const turn of turns)
    for (const item of turn.items) {
      const preview = item.result?.content?.[0]?.text;
      if (
        item.resultArchive &&
        preview?.length === previewSize + 1 &&
        preview.endsWith("…")
      )
        item.outputDeferred = true;
    }
  const results = findAgyToolResults(
    items.map(({ id }) => id),
    nativeIds,
    { home, limit: previewSize },
  );
  for (const item of items) {
    const result = results.get(item.id);
    if (result.status !== "available") {
      item.resultStatus = result;
      continue;
    }
    const { nativeId, tool, text } = result;
    item.result = {
      content: [{ type: "text", text }],
    };
    item.nativeTool = tool;
    item.resultArchive = nativeId;
    item.resultStatus = { status: "available" };
    if (result.truncated) item.outputDeferred = true;
  }
}

export function readAgyToolItems(session, { turnId, itemIds }, options) {
  if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > 100)
    throw new Error("请指定 1–100 个条目");
  const turn = session.turns.find(({ id }) => id === turnId);
  if (!turn) throw new Error("对话中找不到该轮次");
  const ids = new Set(itemIds);
  const items = turn.items.filter(({ id }) => ids.has(id));
  const archived = items.filter(
    (item) =>
      item.type === "mcpToolCall" && (item.resultArchive || !item.result),
  );
  const results = findAgyToolResults(
    archived.map(({ id }) => id),
    [
      session.nativeId,
      session.previousNativeId,
      ...archived.map(({ resultArchive }) => resultArchive),
    ].filter(Boolean),
    options,
  );
  return {
    data: items.map((item) => {
      const full = results.get(item.id);
      if (!full) return { turnId, item };
      if (full.status !== "available") throw new Error(full.error);
      return {
        turnId,
        item: {
          ...item,
          outputDeferred: false,
          result: { content: [{ type: "text", text: full.text }] },
        },
      };
    }),
  };
}
