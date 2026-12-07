import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nativePath } from "./tmp_function/native-history-index.mjs";

export const secretaryName = "claudex-secretary";
const unknown = (reason) => ({
  status: "unknown",
  error: "无法确认 Antigravity 普通代理：" + reason,
});

export function reportUnknownAgyRole(evidence, nativeId) {
  if (evidence?.status === "unknown")
    console.warn(`[agy] 角色未确认 (${nativeId}) ${evidence.error}`);
}

export async function savedAgyAgent(
  nativeId,
  directory = join(homedir(), ".gemini", "antigravity-cli"),
) {
  if (!nativeId) return unknown("缺少原生会话 ID");
  let database;
  try {
    const path = nativePath(directory, "conversation_summaries.db");
    if (!path) return unknown("缺少原生会话摘要库");
    database = new DatabaseSync(path, { readOnly: true });
    const columns = database
      .prepare("PRAGMA table_info(conversation_summaries)")
      .all();
    if (!columns.some(({ name }) => name === "agent_name"))
      return unknown("原生会话摘要缺少 agent_name 列");
    const agent = database
      .prepare(
        "SELECT agent_name FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(nativeId)?.agent_name;
    if (typeof agent !== "string" || !agent.trim())
      return unknown("原生会话摘要缺少角色名称");
    return { status: agent !== secretaryName ? "matched" : "mismatch", agent };
  } catch (error) {
    return unknown(error.message);
  } finally {
    database?.close();
  }
}
