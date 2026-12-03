export function exchangeGatewayOperation(
  store,
  runtimeId,
  context,
  name,
  input,
) {
  if (!store?.externalScheduler || typeof context?.threadId !== "string")
    throw new Error("Exchange service connection is required");
  if (input?.task?.parentId !== context.threadId)
    throw new Error("Execution source session mismatch");
  if (name === "exchange/recordExecution")
    return store.recordExecution(runtimeId, context, input.request, input.task);
  if (name === "exchange/projectExecution")
    return store.projectExecution(runtimeId, input.task);
  if (
    name === "exchange/result" &&
    input.envelope?.to?.threadId === context.threadId
  )
    return store.deliverExchange(
      input.envelope,
      input.task,
      input.notice,
      runtimeId,
    );
  throw new Error("Unknown Exchange gateway operation");
}
