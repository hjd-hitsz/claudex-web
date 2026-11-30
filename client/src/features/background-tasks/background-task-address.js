export const backgroundTaskKey = (task) =>
  JSON.stringify([task.threadId, task.executionThreadId, task.id]);

export function backgroundTaskParams(task) {
  return {
    threadId: task.threadId,
    taskId: task.id,
    ...(task.executionThreadId && {
      executionThreadId: task.executionThreadId,
    }),
  };
}
