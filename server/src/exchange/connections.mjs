import { randomUUID } from "node:crypto";

export function createExchangeConnections(ledger, backends) {
  const entries = new Map();
  function ended(runtimeId) {
    const old = entries.get(runtimeId);
    if (old) ledger.endGeneration(old.id);
    entries.delete(runtimeId);
  }
  return {
    current(runtimeId) {
      const adapter = backends.get(runtimeId)?.getAdapter();
      if (!adapter) return null;
      const old = entries.get(runtimeId);
      if (old?.adapter === adapter) return old.id;
      ended(runtimeId);
      const id = ledger.generation(runtimeId, randomUUID());
      entries.set(runtimeId, { adapter, id });
      return id;
    },
    changed(runtimeId, ready) {
      if (!ready) ended(runtimeId);
    },
    close() {
      for (const runtimeId of entries.keys()) ended(runtimeId);
    },
  };
}
