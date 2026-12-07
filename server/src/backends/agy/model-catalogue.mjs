import { acpConfiguration } from "./acp-models.mjs";
import { acpCapabilities } from "./acp-capabilities.mjs";

const refreshInterval = 5 * 60 * 1000;

export function createAgyModelCatalogue({ read, publish }) {
  let cached;
  let pending;
  let timer;
  let closed = false;

  function refresh() {
    if (pending) return pending;
    if (closed) return Promise.reject(new Error("agy 模型目录已关闭"));
    clearTimeout(timer);
    pending = read()
      .then((value) => {
        const result = {
          ...value,
          catalogue: { status: value.models.length ? "ready" : "empty" },
        };
        if (!closed) {
          const changed = JSON.stringify(cached) !== JSON.stringify(result);
          cached = result;
          if (changed) publish(result);
        }
        return result;
      })
      .catch((error) => {
        if (closed) throw error;
        const result = {
          ...(cached ?? { models: [] }),
          catalogue: {
            status:
              cached && cached.catalogue.status !== "failed"
                ? "stale"
                : "failed",
            error: "读取 Antigravity 模型目录失败：" + error.message,
          },
        };
        if (JSON.stringify(cached) !== JSON.stringify(result)) publish(result);
        cached = result;
        return result;
      })
      .finally(() => {
        pending = undefined;
        if (closed) return;
        timer = setTimeout(() => refresh().catch(() => {}), refreshInterval);
        timer.unref?.();
      });
    return pending;
  }

  return {
    get: () => (cached ? Promise.resolve(cached) : refresh()),
    restore(value) {
      cached = {
        ...value,
        catalogue: { status: value.models.length ? "ready" : "empty" },
      };
      timer = setTimeout(() => refresh().catch(() => {}), refreshInterval);
      timer.unref?.();
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

export async function readAcpCatalogue(
  client,
  initialize,
  cwd,
  readRole,
  readCommands,
) {
  const initialized = await initialize(client);
  const { close, appendSystemPrompt } = acpCapabilities(initialized);
  const role = appendSystemPrompt ? await readRole() : undefined;
  const result = await client.call("session/new", {
    cwd,
    mcpServers: [],
    ...(role && { _meta: { antigravity: { systemPrompt: { append: role } } } }),
  });
  try {
    await readCommands();
  } finally {
    if (close)
      await client.call("session/close", { sessionId: result.sessionId });
  }
  const configuration = acpConfiguration(result);
  if (!Array.isArray(result.configOptions) && !result.models?.availableModels)
    throw new Error("ACP 会话未报告模型目录");
  return configuration;
}
