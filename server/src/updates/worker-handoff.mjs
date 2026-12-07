import { readTarget, matchesTarget } from "./target.mjs";
import { writePrivateFile } from "../private-file.mjs";
import { join } from "node:path";
import { protectedWork } from "./protected-work.mjs";

// The native ACP owner stays available during control-plane replacement.
// Only a Worker with no live native ownership releases its singleton lease.
export function createWorkerHandoff({
  config,
  stateDir,
  actual,
  state,
  flush,
  shutdown,
}) {
  const accepted = () => (typeof actual === "function" ? actual() : actual);
  let pending;
  let inflight = 0;
  let closing = false;
  let preparing;
  const path = join(stateDir, "update-handoff.json");
  async function refresh() {
    const target = await readTarget(config);
    if (!target || target.withdrawn || matchesTarget(accepted(), target))
      pending = undefined;
    else pending = undefined;
    return target;
  }
  async function prepareOnce(params) {
    if (closing) return { replaced: true };
    const target = await refresh();
    if (
      !target ||
      target.withdrawn ||
      params.generation !== target.generation ||
      params.integrity !== target.integrity
    )
      return { replaced: false, reason: "部署目标已更换或撤回" };
    if (matchesTarget(accepted(), target))
      return { replaced: false, reason: "已同步" };
    await writePrivateFile(
      path,
      JSON.stringify({
        generation: target.generation,
        integrity: target.integrity,
        phase: "updating",
        since: Date.now(),
      }),
    );
    const status = await state();
    if (inflight || protectedWork(status.params))
      return {
        replaced: false,
        protected: true,
        inflight,
        blockers: status.params,
      };
    // Recheck after asynchronous reads and persistence before committing shutdown.
    closing = true;
    try {
      await flush();
      const current = await readTarget(config);
      const latest = await state();
      if (
        inflight ||
        protectedWork(latest.params) ||
        current?.withdrawn ||
        current?.generation !== target.generation ||
        current?.integrity !== target.integrity
      ) {
        closing = false;
        return { replaced: false, protected: true };
      }
      await writePrivateFile(
        path,
        JSON.stringify({ generation: target.generation, phase: "stopping" }),
      );
      setImmediate(shutdown);
      return { replaced: true };
    } catch (error) {
      closing = false;
      throw error;
    }
  }
  return {
    prepare(params) {
      if (!preparing)
        preparing = prepareOnce(params).finally(() => {
          preparing = undefined;
        });
      return preparing;
    },
    refresh,
    get inflight() {
      return inflight;
    },
    get draining() {
      return Boolean(pending) || closing;
    },
    async run(method, params, invoke) {
      if (closing)
        throw new Error("agy 执行服务正在交接，请保留输入等待连接恢复");
      inflight++;
      try {
        return await invoke();
      } finally {
        inflight--;
      }
    },
  };
}
