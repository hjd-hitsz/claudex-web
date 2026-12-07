// Verification uses the same provider context as model and account reads in the UI.
async function verifyClaudeBusiness(call) {
  const { providers } =
    (await call("lan/providers/list").catch((error) => {
      throw new Error(
        `Claude Code 供应商目录读取失败：${error.message}；请检查供应商配置及 CLI 诊断后重试验收`,
      );
    })) || {};
  if (
    !Array.isArray(providers) ||
    providers.some((p) => typeof p?.id !== "string" || !p.id.trim()) ||
    new Set(providers.map((p) => p.id)).size !== providers.length
  )
    throw new Error(
      "Claude Code 供应商目录格式无效，请检查供应商配置后重试验收",
    );
  const paths = [];
  for (const providerId of ["", ...providers.map((p) => p?.id)]) {
    const label = providerId ? `供应商 ${providerId}` : "原生账户";
    try {
      const account = await call("account/read", { providerId });
      if (
        !Object.hasOwn(account || {}, "account") ||
        (account.account !== null &&
          (typeof account.account !== "object" ||
            !["claude", "apiKey", "provider"].includes(account.account.type)))
      )
        throw new Error("account/read 返回格式无效");
      const models = await call("model/list", { providerId });
      if (
        !Array.isArray(models?.data) ||
        models.data.some(
          (model) => typeof model?.id !== "string" || !model.id.trim(),
        )
      )
        throw new Error("model/list 返回格式无效");
      if (!providerId && account.account === null) {
        paths.push({ providerId, account: "unavailable", modelCount: 0 });
        continue;
      }
      if (
        account.account === null ||
        (providerId &&
          (account.account.type !== "provider" ||
            account.account.providerId !== providerId))
      )
        throw new Error("account/read 未返回所选供应商身份");
      if (!models.data.length) throw new Error("model/list 未返回可用模型");
      paths.push({
        providerId,
        account: "available",
        modelCount: models.data.length,
        usage: account.usageSupported === true ? "supported" : "unsupported",
      });
    } catch (error) {
      throw new Error(
        `Claude Code ${label}业务读取失败：${error.message}；请检查该路径的账户、供应商配置及 CLI 诊断后重试验收`,
      );
    }
  }
  if (!paths.some((path) => path.account === "available"))
    throw new Error(
      "Claude Code 业务不可用：原生账户未登录，且没有已启用的第三方供应商；请登录 Claude Code 或配置供应商后重试验收",
    );
  return paths;
}

// Only an observed executor handoff defers a rejected read.
export async function verifyBackendBusiness(backends, current, call) {
  const results = {};
  for (const backend of backends.filter((b) => b.enabled)) {
    const handoff = () => current(backend.id)?.runtime?.upgrading === true;
    if (handoff()) return { pendingExecutor: backend.id };
    if (!backend.ready) {
      const observed = current(backend.id) ?? backend;
      if (observed.connectionStatus === "connecting")
        return { pendingBackend: backend.id };
      const error = observed.error || backend.error;
      if (error)
        throw new Error(
          backend.name + " 连接失败：" + (error.message || error),
        );
      return { pendingBackend: backend.id };
    }
    try {
      if (backend.id === "claude") {
        const paths = await verifyClaudeBusiness((method, params) =>
          call(backend.id, method, params),
        );
        results.paths = { ...results.paths, [backend.id]: paths };
      } else {
        const models = await call(backend.id, "model/list");
        const local =
          backend.id === "agy"
            ? await call(backend.id, "thread/list", { limit: 1 })
            : await call(backend.id, "account/read");
        if (
          !Array.isArray(models?.data) ||
          (backend.id === "agy"
            ? !Array.isArray(local?.data)
            : !Object.hasOwn(local || {}, "account"))
        )
          throw new Error(backend.name + " 业务读取失败");
      }
      results[backend.id] = true;
    } catch (error) {
      if (handoff()) return { pendingExecutor: backend.id };
      throw error;
    }
  }
  return results;
}
