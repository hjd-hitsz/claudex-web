// Existing managed tasks retain their owning Codex executor and background_cancel channel.
import { join } from "node:path";
import {
  privateDirectory,
  taskRequest,
} from "../../../../../packages/background-terminal/client.mjs";
import { readTaskLog } from "../../../../../packages/background-terminal/log.mjs";
import { runtimeIdentity } from "../../../conversation-manager/address.mjs";
import { validateBackend } from "../../configuration.mjs";
import { agyPage } from "../session-store.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function summary({
  id,
  command,
  title,
  status,
  startedAt,
  completedAt,
  exitCode,
  nextCheckAt,
  checkDelivery,
}) {
  return {
    id,
    backendId: "agy",
    source: "managed",
    canStop: status === "running",
    command,
    title,
    status,
    startedAt,
    completedAt,
    exitCode,
    nextCheckAt,
    checkDelivery,
  };
}

export function agyBackgroundMethods({
  config,
  store,
  request = taskRequest,
  readLog = readTaskLog,
  resolveDirectory = privateDirectory,
}) {
  const directory =
    config.backgroundTaskDir || join(config.configDir, "background-terminal");
  function tool(executor, name, args = {}) {
    return request(directory, "tool", {
      name,
      args,
      threadId: executor.threadId,
      expectedUpstream: new URL(config.upstreamUrl).href,
    });
  }

  async function locate(threadId) {
    const state = await store.read();
    const session = store.session(state, threadId);
    const delegates = Object.values(state.tasks || {}).filter(
      (task) =>
        task.parentId === session.id &&
        task.target === "codex" &&
        task.executor?.threadId,
    );
    if (!delegates.length) return { entries: [], status: "empty" };
    const runtime = runtimeIdentity(
      validateBackend({ id: "codex", type: "codex" }, config),
    );
    const executors = new Map(
      delegates
        .map(({ executor }) => executor)
        .filter(({ runtimeId }) => runtimeId === runtime)
        .map((executor) => [executor.threadId, executor]),
    );
    const results = await Promise.allSettled(
      [...executors.values()].map(async (executor) => {
        const { jobs } = await tool(executor, "background_list");
        return jobs
          .filter(
            (job) =>
              !job.native &&
              job.threadId === executor.threadId &&
              uuid.test(job.id),
          )
          .map((job) => ({ job, executor }));
      }),
    );
    const entries = results.flatMap((result) =>
      result.status === "fulfilled" ? result.value : [],
    );
    const failed =
      results.filter(({ status }) => status === "rejected").length +
      delegates.filter(({ executor }) => executor.runtimeId !== runtime).length;
    const status = failed
      ? entries.length
        ? "partial"
        : "failed"
      : entries.length
        ? "ready"
        : "empty";
    return {
      entries,
      status,
      ...(failed && {
        error: `无法读取 ${failed} 个委派执行端的后台终端，请检查连接后重试`,
      }),
    };
  }

  async function owned({ threadId, taskId }) {
    const { entries, error } = await locate(threadId);
    const entry = entries.find(({ job }) => job.id === taskId);
    if (entry) return entry;
    throw new Error(error || "该对话中没有此后台终端");
  }
  const running = ({ job }) => job.status === "running";
  async function stop({ job, executor }) {
    if (job.status === "running")
      await tool(executor, "background_cancel", { job_id: job.id });
    return {};
  }

  return new Map([
    [
      "thread/backgroundTasks/list",
      async ({ threadId }) => {
        const { entries, error } = await locate(threadId);
        const tasks = entries.filter(running).map(({ job }) => summary(job));
        const completed = entries
          .filter((entry) => !running(entry))
          .map(({ job }) => summary(job));
        return {
          tasks,
          ...(completed.length && { completed }),
          status: error
            ? tasks.length
              ? "partial"
              : "failed"
            : tasks.length
              ? "ready"
              : completed.length
                ? "ready"
                : "empty",
          ...(error && { error }),
        };
      },
    ],
    [
      "thread/backgroundTasks/read",
      async (params) => {
        const { job } = await owned(params);
        // 网页查看日志时保留执行端的任务完成投递状态。
        const logPath = join(
          await resolveDirectory(directory),
          `output-${job.id}.log`,
        );
        const log = await readLog(
          logPath,
          params.logOffset,
          8192,
          params.logCursor === true
            ? { identity: params.logIdentity, revision: params.logRevision }
            : undefined,
        );
        const { output, offset } = log;
        return {
          ...summary(job),
          ...log,
          output,
          logPath,
          truncated: offset > 0,
          logTruncated: job.logTruncated,
        };
      },
    ],
    [
      "thread/backgroundTasks/cancel",
      async (params) => stop(await owned(params)),
    ],
    [
      "thread/backgroundTerminals/list",
      async (params) => {
        const { entries, status, error } = await locate(params.threadId);
        return {
          ...agyPage(
            entries.filter(running).map(({ job }) => ({
              processId: job.id,
              command: job.command,
              cwd: job.cwd,
            })),
            params,
          ),
          status,
          ...(error && { error }),
        };
      },
    ],
    [
      "thread/backgroundTerminals/clean",
      async ({ threadId }) => {
        const { entries, error } = await locate(threadId);
        const results = await Promise.allSettled(
          entries.filter(running).map(stop),
        );
        if (error || results.some(({ status }) => status === "rejected"))
          throw new Error("部分后台终端暂时无法停止，请刷新后重试");
        return {};
      },
    ],
  ]);
}
