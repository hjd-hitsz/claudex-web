import { mapResult } from "../identity-mapping.mjs";
import { delegationBackgroundMethods } from "./background-tasks.mjs";
import {
  agyHistoryMethods,
  isDelegationThread,
} from "./delegation-history.mjs";

function delegationRequest(delegation, method, params, target, readLocal) {
  if (
    target.backendId !== "agy" &&
    method === "thread/backgroundTasks/list" &&
    params.includeRelated === true &&
    !isDelegationThread(target.nativeId)
  )
    return Promise.allSettled([
      Promise.resolve().then(() =>
        readLocal(target.backendId, method, {
          ...params,
          threadId: target.nativeId,
        }),
      ),
      delegation.listBackgroundTasks(params.threadId),
    ]).then((responses) => {
      const [local, related] = responses.map((response) =>
        response.status === "fulfilled"
          ? response.value
          : {
              tasks: [],
              status: "failed",
              error: response.reason.message,
            },
      );
      const tasks = [...local.tasks, ...related.tasks];
      const error = [local.error, related.error].filter(Boolean).join("。");
      return {
        ...local,
        tasks,
        completed: [...(local.completed || []), ...(related.completed || [])],
        ...(error && { status: tasks.length ? "partial" : "failed", error }),
      };
    });
  if (
    target.backendId !== "agy" &&
    isDelegationThread(target.nativeId) &&
    delegationBackgroundMethods.has(method)
  )
    return delegation.requestBackgroundTask(target.backendId, method, {
      ...params,
      threadId: target.nativeId,
    });
  if (method === "lan/delegation/tasks")
    return delegation.tasks(params.threadId);
  if (method === "lan/delegation/respond")
    return delegation.respond({
      id: params.requestId,
      threadId: params.threadId,
      result: params.result,
      error: params.error,
    });
  if (method === "lan/delegation/cancel")
    return delegation.cancel(params.threadId, params.taskId);
  if (
    target.backendId !== "agy" &&
    isDelegationThread(target.nativeId) &&
    (agyHistoryMethods.has(method) || method === "lan/agents/messages")
  )
    return delegation
      .history(method, { ...params, threadId: target.nativeId })
      .then((result) => mapResult(result, target.backendId, method));
}

export const createDelegationRequests =
  (delegation, readLocal) => (method, params, target) =>
    delegationRequest(delegation, method, params, target, readLocal);
