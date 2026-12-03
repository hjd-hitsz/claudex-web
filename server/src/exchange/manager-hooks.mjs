import { runtimeIdentity } from "../conversation-manager/address.mjs";

export function exchangeManagerHooks(getStore) {
  return {
    recordExecutionExchange: (...args) =>
      getStore()?.recordExecution?.(...args),
    observeExecutionExchange: (...args) =>
      getStore()?.projectExecution?.(...args),
    connectionState: (backend, ready) =>
      getStore()?.connectionState?.(runtimeIdentity(backend), ready),
    deliverExchange: (...args) => getStore()?.deliverExchange?.(...args),
  };
}
