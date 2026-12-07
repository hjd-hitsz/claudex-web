import { createGoalActivityIndex } from "./goal-activity.mjs";
import { join } from "node:path";
import { createStorage } from "../storage.mjs";
import { createExchangeRuntimeStorage } from "../../exchange/runtime-storage.mjs";
import { runtimeIdentity } from "../../conversation-manager/address.mjs";

export const nowSeconds = () => Date.now() / 1000;
export const agySessionStatePath = (directory) => join(directory, "state.json");

export const createConfiguredAgyStore = (backend, config) =>
  createAgyStore(backend.stateDir, {
    ledgerPath:
      config.exchangeLedgerPath ??
      join(config.configDir, "conversation-manager", "exchange.sqlite"),
    backend,
  });

export function createAgyStore(directory, exchange) {
  const storage = (
    exchange?.ledgerPath
      ? (path, data) =>
          createExchangeRuntimeStorage(path, data, {
            ...exchange,
            runtimeId: exchange.runtimeId ?? runtimeIdentity(exchange.backend),
            format: "agy_json",
            skipUnchanged: true,
          })
      : createStorage
  )(agySessionStatePath(directory), {
    sessions: {},
    tasks: {},
    receipts: {},
    goalUsageEntries: {},
    notices: {},
  });
  const goals = createGoalActivityIndex();
  async function update(change, ...args) {
    const touched = new Set();
    let replaced = false;
    const data = await storage
      .update(
        async (current) => {
          if (!current) {
            replaced = true;
            return change(current);
          }
          if (!goals.get()) goals.seed(current);
          const sessions = current.sessions;
          current.sessions = new Proxy(sessions, {
            get(target, id) {
              touched.add(id);
              return target[id];
            },
            set(target, id, value) {
              touched.add(id);
              target[id] = value;
              return true;
            },
            deleteProperty(target, id) {
              touched.add(id);
              return delete target[id];
            },
          });
          let next;
          try {
            next = await change(current);
          } finally {
            current.sessions = sessions;
          }
          replaced = next !== current;
          return next;
        },
        ...args,
      )
      .catch((error) => {
        goals.invalidate();
        throw error;
      });
    if (replaced) goals.seed(data);
    else goals.update(data, touched);
    return data;
  }
  return {
    ...storage,
    update,
    replace: (data) => update(() => data, false),
    goalMetrics: goals.metrics,
    async goalSessions() {
      if (!goals.get()) goals.seed(await this.read());
      return goals.get();
    },
    async change(change) {
      let result;
      await update((data) => {
        result = change(data);
        return data;
      });
      return result;
    },
    session(data, id) {
      const session = data.sessions[id];
      if (!session || session.deleted) throw new Error("agy 对话不存在");
      return session;
    },
  };
}

export function agyThread(session, active) {
  const {
    id,
    cwd,
    name,
    archived,
    createdAt,
    updatedAt,
    source,
    model,
    effort,
  } = session;
  return {
    id,
    cwd,
    name,
    createdAt,
    updatedAt,
    model,
    reasoningEffort: effort,
    tokenUsage: session.tokenUsage,
    nativeTasks: Object.values(session.nativeTasks || {}),
    nativeExecution: session.nativeExecution,
    parentThreadId: session.source?.threadId,
    threadSource: session.threadSource,
    originator: "claudex_web",
    preview: name || "新对话",
    path: archived ? "/archived_sessions/" : "",
    archived: Boolean(archived),
    status: { type: active ? "active" : "idle" },
  };
}

export function agyPage(values, { cursor, limit }, descending = true) {
  const offset = cursor == null ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("无效的 agy 分页位置");
  const size = Math.max(1, Math.min(Number(limit) || 50, 200));
  const data = (descending ? values.toReversed() : values).slice(
    offset,
    offset + size,
  );
  return {
    data,
    nextCursor:
      offset + data.length < values.length
        ? String(offset + data.length)
        : null,
  };
}
