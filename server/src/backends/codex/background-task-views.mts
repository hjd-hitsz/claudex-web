import { join } from "node:path";
import {
  privateDirectory,
  taskRequest,
} from "../../../../packages/background-terminal/client.mjs";
import { readTaskLog } from "../../../../packages/background-terminal/log.mjs";
import type { NativeParams } from "./native-protocol.d.mts";
import type { createBackgroundService } from "./background-service.mjs";
import { createCodexBackgroundActivity } from "./background-activity.mjs";
import type { createUpstream } from "./upstream.mjs";
import { backgroundTaskScope } from "./background-task-scope.mjs";
import { nativeTaskPrefix, nativeTaskViews } from "./native-task-views.mjs";
import { supportsBackgroundTerminal } from "../../config.mjs";

type Job = {
  id: string;
  title: string;
  command: string;
  status: string;
  startedAt: number;
  completedAt?: number;
  delivery?: string;
  exitCode?: number | null;
  nextCheckAt?: number;
  checkDelivery?: string;
  logTruncated?: boolean;
  native?: { itemId: string; processId: string };
};
type CheckReceipt = { id: string; deliveredAt: number };

export function codexBackgroundTasks(
  transport: ReturnType<typeof createUpstream>,
  background: ReturnType<typeof createBackgroundService> | undefined,
  upstream: string,
) {
  const backgroundActivity = createCodexBackgroundActivity(
    transport,
    background,
    upstream,
  );
  return {
    backgroundActivity,
    backgroundViews: backgroundTaskViews(
      background,
      upstream,
      transport.call,
      backgroundActivity,
    ),
  };
}

function backgroundTaskViews(
  background: ReturnType<typeof createBackgroundService> | undefined,
  upstream: string,
  call: ReturnType<typeof createUpstream>["call"],
  activity: ReturnType<typeof createCodexBackgroundActivity>,
) {
  const expectedUpstream = new URL(upstream).href;
  const native = nativeTaskViews(call, supportsBackgroundTerminal(upstream));
  const scope = backgroundTaskScope(call, activity);
  function tool(
    threadId: string,
    name: string,
    args: Record<string, unknown> = {},
  ) {
    if (!background) throw new Error("Codex 后台任务服务不可用");
    return taskRequest(background.directory, "tool", {
      name,
      args,
      threadId,
      expectedUpstream,
    });
  }
  const list = async (
    threadId?: string,
  ): Promise<{ jobs: Job[]; checks?: CheckReceipt[] }> => {
    if (!background?.available || !background.listening()) return { jobs: [] };
    if (typeof threadId !== "string" || !threadId)
      throw new Error("缺少所属对话");
    return (await tool(threadId, "background_list")) as {
      jobs: Job[];
      checks?: CheckReceipt[];
    };
  };
  const summary = ({
    id,
    title,
    command,
    status,
    startedAt,
    completedAt,
    delivery,
    exitCode,
    nextCheckAt,
    checkDelivery,
  }: Job) => ({
    id,
    source: "managed",
    title,
    command,
    status,
    startedAt,
    completedAt,
    delivery,
    exitCode,
    nextCheckAt,
    checkDelivery,
  });
  async function listRunning(threadId: string, jobs: Job[]) {
    const nativeItems = await native.list(threadId);
    const liveNative = new Set(nativeItems.map((item) => item.processId));
    const running = jobs.filter(
      (job) =>
        job.status === "running" &&
        (!job.native || liveNative.has(job.native.processId)),
    );
    const watched = new Set(running.map((job) => job.native?.processId));
    return [
      ...running.map(summary),
      ...nativeItems
        .filter((item) => !watched.has(item.processId))
        .map((item) => ({
          id: nativeTaskPrefix + item.itemId,
          source: "native",
          title: item.command,
          status: "running",
        })),
    ];
  }
  async function owned({ threadId, executionThreadId, taskId }: NativeParams) {
    if (!threadId || typeof taskId !== "string")
      throw new Error("缺少后台终端标识");
    if (
      typeof executionThreadId === "string" &&
      executionThreadId !== threadId
    ) {
      await scope.verify(threadId, executionThreadId);
      threadId = executionThreadId;
    }
    const itemId = taskId.startsWith(nativeTaskPrefix)
      ? taskId.slice(nativeTaskPrefix.length)
      : null;
    const { jobs } = await list(threadId);
    const job = jobs.find((job) =>
      itemId ? job.native?.itemId === itemId : job.id === taskId,
    );
    if (job && /^[a-f0-9-]{36}$/.test(job.id)) return { threadId, job };
    if (itemId) return { threadId, itemId };
    throw new Error("该对话中没有此后台任务");
  }
  return new Map<string, (params: NativeParams) => Promise<unknown>>([
    [
      "thread/backgroundTasks/list",
      async ({ threadId, includeRelated }) => {
        const { jobs, checks } = await list(threadId);
        const direct = {
          checks,
          tasks: jobs.filter((job) => job.status === "running").map(summary),
          completed: jobs
            .filter(
              (job) => job.status !== "running" && job.delivery === "accepted",
            )
            .slice(0, 20)
            .map(summary),
        };
        if (includeRelated !== true || !threadId) return direct;
        const [root, descendants] = await Promise.allSettled([
          listRunning(threadId, jobs),
          scope.descendants(threadId),
        ]);
        const children = await Promise.allSettled(
          (descendants.status === "fulfilled"
            ? descendants.value.threads
            : []
          ).map(async ({ id, label }) => {
            const { jobs } = await list(id);
            return (await listRunning(id, jobs)).map((task) => ({
              ...task,
              threadId: id,
              owner: { kind: "agent", id, label },
            }));
          }),
        );
        const partial =
          root.status === "rejected" ||
          descendants.status === "rejected" ||
          !descendants.value.complete ||
          children.some(({ status }) => status === "rejected");
        return {
          ...direct,
          tasks: [
            ...(root.status === "fulfilled" ? root.value : direct.tasks),
            ...children.flatMap((result) =>
              result.status === "fulfilled" ? result.value : [],
            ),
          ],
          ...(partial && {
            status: "partial",
            error: "部分 Codex 后台终端暂时无法读取",
          }),
        };
      },
    ],
    [
      "thread/backgroundTasks/read",
      async (params) => {
        const { job, itemId, threadId } = await owned(params);
        if (!job) return native.read(threadId, itemId);
        if (!background) throw new Error("Codex 后台任务服务不可用");
        const directory = await privateDirectory(background.directory);
        // 查看输出保留原任务服务的完成投递状态。
        const logPath = join(directory, `output-${job.id}.log`);
        const log = await readTaskLog(
          logPath,
          typeof params.logOffset === "number" ? params.logOffset : undefined,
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
      async (params) => {
        const { job, itemId, threadId } = await owned(params);
        if (!job) return native.stop(threadId, itemId);
        if (job.status === "running")
          return await tool(threadId, "background_cancel", {
            job_id: job.id,
          });
        return {};
      },
    ],
  ]);
}
