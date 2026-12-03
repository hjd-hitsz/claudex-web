import { runtimeIdentity } from "../conversation-manager/address.mjs";

export function exchangeManagerHooks(getStore) {
  return {
    connectionState: (backend, ready) =>
      getStore()?.connectionState?.(runtimeIdentity(backend), ready),
  };
}
