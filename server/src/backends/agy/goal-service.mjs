import { createAgyGoals } from "./goals.mjs";
import { createGoalAccounting } from "./goal-accounting.mjs";
import { createAgyGoalRuntime } from "./goal-runtime.mjs";
import { nowSeconds } from "./session-store.mjs";
import { runtimeIdentity } from "../../conversation-manager/address.mjs";

export function createAgyGoalService({ store, sessions, backend, emit }) {
  const accounting = createGoalAccounting({
    store,
    runtimeId: runtimeIdentity(backend),
    now: nowSeconds,
  });
  const goals = createAgyGoals({
    store,
    emit,
    accounting,
    changed: () => runtime.wake(),
    interrupt: (id, runId) => {
      const live = sessions().active.get(id);
      if (live?.goalRunId === runId || (!live && sessions().native.busy(id)))
        sessions().cancelGoal(id);
    },
  });
  const runtime = createAgyGoalRuntime({
    store,
    goals,
    accounting,
    sessions,
    emit,
  });
  return { goals, goalRuntime: runtime };
}
