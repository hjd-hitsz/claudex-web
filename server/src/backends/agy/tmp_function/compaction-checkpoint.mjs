// ACP 缺口：agy 1.5.18 的 session/compact 返回 -32601。session/prompt 的
// /compact 会生成原生检查点，手动和自动整理均未发出 compaction_update。
// agy 1.5.18 和 1.5.19 的隔离 Gemini 会话均持久化成功检查点
// CORTEX_STEP_TYPE_CHECKPOINT（23，DONE = 3）。本模块只读取检查点序号。
// 运行时按 steps 列和序号校验格式，读取失败交由整理跟踪显示。
// 切换条件：ACP 发出同一会话的整理生命周期和整理后用量时，移除此读取。
// 登记见 docs/future_plan.md#缺口登记。
import { homedir } from "node:os";
import { join } from "node:path";
import { nativeStepsFailure, withNativeSteps } from "./native-steps.mjs";

export function readAgyCheckpoint(
  nativeId,
  directory = join(homedir(), ".gemini", "antigravity-cli"),
) {
  try {
    const row = withNativeSteps(
      directory,
      nativeId,
      ["idx", "step_type", "status"],
      (db) =>
        db
          .prepare(
            "SELECT MAX(idx) AS checkpoint FROM steps WHERE step_type = 23 AND status = 3",
          )
          .get(),
    );
    if (!row)
      return {
        status: "notFound",
        error: "找不到原生会话数据库，无法读取检查点",
      };
    const { checkpoint } = row;
    if (checkpoint === null) return { status: "empty" };
    if (!Number.isSafeInteger(checkpoint) || checkpoint < 0)
      throw new Error("检查点序号无效");
    return { status: "found", checkpoint };
  } catch (error) {
    return nativeStepsFailure(error);
  }
}
