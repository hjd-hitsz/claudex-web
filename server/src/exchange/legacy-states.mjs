const deliveries = {
  accepted: "pending",
  queued: "waiting",
  dispatching: "reconcile_pending",
  unknown: "reconcile_pending",
  delivered: "delivered",
  failed: "failed",
  unconfirmed: "closed_unresolved",
  submitting: "reconcile_pending",
  uncertain: "reconcile_pending",
  superseded: "closed_unresolved",
};
const executions = {
  accepted: "accepted",
  starting: "starting",
  running: "running",
  waiting: "running",
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  stopped_by_user: "cancelled",
  unknown: "closed_unresolved",
};

export function legacyDelivery(value) {
  if (!Object.hasOwn(deliveries, value))
    throw new Error(`Unsupported legacy delivery: ${value}`);
  return deliveries[value];
}

export function legacyExecution(value) {
  if (!Object.hasOwn(executions, value))
    throw new Error(`Unsupported legacy execution: ${value}`);
  return executions[value];
}
