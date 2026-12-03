import { join } from "node:path";
import { createWorkActivityReader } from "../../exchange/work-views.mjs";

export const nativeDelegationStatePath = (configDir) =>
  join(configDir, "delegation", "state.json");

export function createDelegationActivity(configDir, agyEnabled, ledgerPath) {
  const read = createWorkActivityReader(
    ledgerPath ?? join(configDir, "conversation-manager", "exchange.sqlite"),
  );
  return async () =>
    (await read()).filter(
      ({ threadId }) => !threadId.startsWith("backend:agy:") || agyEnabled(),
    );
}
