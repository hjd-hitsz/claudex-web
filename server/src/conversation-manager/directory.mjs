import { normalize } from "node:path";
import {
  resourceId,
  resourceTarget,
} from "../../../shared/backend-identity.mjs";
import { decodeAddress, externalId, sameAddress } from "./address.mjs";

export function deliveryBlock(thread) {
  if (!thread) return "目标会话已不存在或不可访问";
  if (thread.archived) return "目标会话已归档";
  if (thread.canAcceptDirectInput === false || thread.discoverable === false)
    return thread.deliveryReason || "目标会话不接收直接消息";
}

export function createConversationDirectory(backends, observe, activitySource) {
  const runtime = (backendId) =>
    [...backends].find(([, entry]) => entry.backendId === backendId)?.[0];

  function address(value, fallbackRuntime) {
    if (typeof value !== "string" || !value.trim())
      throw new Error("会话标识无效");
    if (value.startsWith("conversation:")) return decodeAddress(value);
    if (!value.startsWith("backend:") && fallbackRuntime)
      return { runtimeId: fallbackRuntime, threadId: value };
    const { backendId, nativeId } = resourceTarget(value);
    const runtimeId = runtime(backendId);
    if (!runtimeId) throw new Error("目标会话运行时已移除");
    return { runtimeId, threadId: nativeId };
  }

  function target(actor) {
    const entry = backends.get(actor.runtimeId);
    if (!entry?.enabled) throw new Error("目标会话运行时已移除或停用");
    return entry;
  }

  function assertCurrent(actor, entry, adapter) {
    if (target(actor) !== entry || entry.getAdapter() !== adapter)
      throw new Error("目标会话运行时已变更，请重试");
  }

  async function read(actor) {
    const entry = target(actor);
    const adapter = entry.getAdapter();
    if (!adapter) throw new Error("目标会话运行时暂时离线");
    const thread = await adapter.readThread(actor.threadId);
    assertCurrent(actor, entry, adapter);
    if (!thread || thread.readable === false)
      throw new Error("目标会话不可读取");
    return { entry, adapter, thread };
  }

  function describe(entry, runtimeId, thread) {
    const reason = deliveryBlock(thread);
    return {
      threadId: externalId({ runtimeId, threadId: thread.threadId }),
      resourceId: resourceId(entry.backendId, thread.threadId),
      backendId: entry.backendId,
      title: thread.title || "",
      cwd: thread.cwd || "",
      archived: Boolean(thread.archived),
      readable: thread.readable !== false,
      canAcceptDirectInput: !reason,
      ...(reason && { deliveryReason: reason }),
      live: Boolean(thread.live),
      status: thread.status || "unknown",
      activities: thread.activities || [],
    };
  }

  async function discover(caller, callerEntry, args) {
    const scope = args.scope ?? "workspace";
    const project = (entry, thread) => {
      const { folderPath } = entry.projectThread(thread);
      const path = folderPath || thread.cwd;
      return {
        path: path && normalize(path),
        id: folderPath ? null : thread.projectId,
      };
    };
    const workspace = project(callerEntry, caller);
    const snapshot = await activitySource.snapshot();
    const entries = [...backends].filter(([, entry]) => entry.enabled);
    const observed = await Promise.allSettled(
      entries.map(([runtimeId, entry]) => observe(entry, runtimeId, snapshot)),
    );
    let complete = snapshot.complete;
    const threads = observed.flatMap((result, index) => {
      const [runtimeId, entry] = entries[index];
      if (result.status === "rejected" || backends.get(runtimeId) !== entry) {
        complete = false;
        return [];
      }
      complete &&=
        result.value.complete &&
        result.value.threads.every(({ status }) => status !== "unknown");
      return result.value.threads
        .filter((thread) => {
          const candidate = project(entry, thread);
          return (
            thread.live &&
            !sameAddress(caller, { runtimeId, threadId: thread.threadId }) &&
            (scope === "global" ||
              (workspace.path && candidate.path === workspace.path) ||
              (entry === callerEntry &&
                workspace.id &&
                candidate.id === workspace.id)) &&
            (!args.title ||
              thread.title?.toLowerCase().includes(args.title.toLowerCase())) &&
            (scope !== "global" || !args.cwd || thread.cwd?.includes(args.cwd))
          );
        })
        .map((thread) => describe(entry, runtimeId, thread));
    });
    return { scope, threads, complete };
  }

  function catalogRecord(thread, backendId) {
    const { threadId, runtimeId } = address(thread.id, runtime(backendId));
    const archived = Boolean(
      thread.archived ||
      thread.path?.split(/[\\/]/).includes("archived_sessions"),
    );
    return {
      ...describe(target({ runtimeId }), runtimeId, {
        ...thread,
        threadId,
        title: thread.name || thread.title || thread.preview,
        archived,
        status: archived
          ? "idle"
          : thread.status?.type === "active"
            ? "running"
            : "idle",
        canAcceptDirectInput:
          !thread.ephemeral && thread.canAcceptDirectInput !== false,
      }),
      id: thread.id,
    };
  }

  return {
    address,
    read,
    describe,
    discover,
    runtime,
    catalogRecord,
    assertCurrent,
  };
}
