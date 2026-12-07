import { agyAuthenticationFailure } from "./account-auth.mjs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { networkProxyEnvironment } from "../network-proxy.mjs";
import { createAgySnapshot } from "./account-snapshot.mjs";

const exec = promisify(execFile);
const labels = { gemini: "Gemini", "3p": "第三方模型" };

export function runAgyUsage(backend, signal, execute = exec) {
  return execute(backend.executable, ["usage", "--json"], {
    cwd: join(backend.stateDir, "launch"),
    env: { ...process.env, ...networkProxyEnvironment(backend.proxy) },
    timeout: 12000,
    maxBuffer: 1024 * 1024,
    signal,
  });
}

export function projectAgyQuota(report) {
  const groups = report?.command?.data?.groups;
  if (report?.status !== "SUCCESS" || !Array.isArray(groups))
    throw new Error("Antigravity usage JSON 缺少有效的额度分组");
  const windows = [];
  const amounts = [];
  const invalid = [];
  for (const [index, group] of groups.entries()) {
    if (!Array.isArray(group?.buckets)) {
      invalid.push(group?.name || String(index));
      continue;
    }
    for (const bucket of group.buckets) {
      const id = bucket?.id;
      if (bucket?.disabled) continue;
      if (typeof id !== "string" || !id) {
        invalid.push("bucket.id");
        continue;
      }
      const period = /^(.*)-(5h|weekly)$/.exec(id);
      const label = period
        ? `${labels[period[1]] || group.name || period[1]} ${period[2] === "weekly" ? "周额度" : "5 小时额度"}`
        : [group.name, bucket.name || id].filter(Boolean).join(" ");
      const time = Date.parse(bucket.reset_time);
      const resetsAt = Number.isFinite(time) ? time / 1000 : undefined;
      if (
        Number.isFinite(bucket.remaining_fraction) &&
        bucket.remaining_fraction >= 0 &&
        bucket.remaining_fraction <= 1
      )
        windows.push({
          id,
          label,
          usedPercent: (1 - bucket.remaining_fraction) * 100,
          resetsAt,
          ...(period && {
            shortLabel: period[2] === "weekly" ? "周" : "5h",
            windowDurationMins: period[2] === "weekly" ? 10080 : 300,
          }),
        });
      else if (
        Number.isFinite(bucket.remaining_amount) &&
        bucket.remaining_amount >= 0
      )
        amounts.push({
          id,
          label,
          remaining: bucket.remaining_amount,
          resetsAt,
        });
      else invalid.push(id);
    }
  }
  windows.sort(
    (a, b) =>
      Number(b.id.startsWith("gemini-")) - Number(a.id.startsWith("gemini-")) ||
      a.id.localeCompare(b.id),
  );
  return {
    status: invalid.length
      ? windows.length || amounts.length
        ? "partial"
        : "failed"
      : windows.length || amounts.length
        ? "ready"
        : "empty",
    observedAt: new Date().toISOString(),
    ...(invalid.length && {
      error: "部分 Antigravity 额度字段无法读取：" + invalid.join("、"),
    }),
    rateLimits: { limitId: "agy", windows, amounts },
  };
}

export function createAgyQuota(getBackend, { execute = exec, now } = {}) {
  return createAgySnapshot({
    getBackend,
    now,
    async collect(backend, signal) {
      const { stdout } = await runAgyUsage(backend, signal, execute);
      const result = projectAgyQuota(JSON.parse(stdout));
      if (result.status === "failed") throw new Error(result.error);
      return result;
    },
    failure(error, snapshot) {
      const authentication = agyAuthenticationFailure(error);
      if (authentication)
        return {
          status: "failed",
          error: error.stderr?.trim() || error.message,
          authentication,
        };
      return snapshot
        ? { ...snapshot, status: "stale", error: error.message }
        : { status: "failed", error: error.stderr?.trim() || error.message };
    },
  });
}
