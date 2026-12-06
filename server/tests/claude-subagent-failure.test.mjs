import test from "node:test";
import assert from "node:assert/strict";
import { createProviders } from "../src/backends/providers.mjs";
import { resolveSubagentProvider } from "../src/backends/claude/model-options.mjs";
import { createProviderTransport } from "../src/backends/claude/provider-transport.mjs";
import { messagesServer } from "../../tests/helpers/claude-messages-server.mjs";

for (const failure of ["disabled", "removed", "missing-model"])
  test(`${failure}: 子代理配置失效时主请求正常，错误仅返回子代理且修复后恢复`, async (t) => {
    const main = await messagesServer();
    const child = await messagesServer();
    t.after(async () => {
      await main.close();
      await child.close();
    });
    const primary = {
      id: "primary",
      apiKey: "main-key",
      baseUrl: main.url,
      models: ["main-model"],
    };
    const secondary = {
      id: "secondary",
      backendId: "claude",
      apiKey: "child-key",
      baseUrl: child.url,
      models: ["child-model"],
    };
    let saved =
      failure === "disabled"
        ? [{ ...secondary, enabled: false }]
        : failure === "removed"
          ? []
          : [{ ...secondary, models: ["other-model"] }];
    const providers = createProviders({ readProviders: async () => saved });
    const backend = {
      id: "claude",
      subagentProviderId: "secondary",
      subagentModel: "child-model",
    };
    const unavailable = await resolveSubagentProvider(
      backend,
      providers,
      primary,
    );
    assert.match(unavailable.error, /子代理模型 child-model.*secondary/);
    const proxy = await createProviderTransport(primary, {
      provider: unavailable,
      model: backend.subagentModel,
    });
    t.after(() => proxy.close());
    async function send(model) {
      return fetch(proxy.url + "/v1/messages", {
        method: "POST",
        headers: { "x-api-key": proxy.token },
        body: JSON.stringify({ model, messages: [] }),
      });
    }
    assert.equal((await send("main-model")).status, 200);
    const response = await send(proxy.subagentModel);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.message, unavailable.error);
    assert.equal(main.requests.length, 1);
    assert.equal(child.requests.length, 0);
    // Main-provider validation retains its own failure boundary.
    if (failure !== "missing-model")
      await assert.rejects(providers.get("claude", "secondary"), /供应商已/);
    saved = [secondary];
    const restored = await resolveSubagentProvider(backend, providers, primary);
    assert.equal(restored.error, undefined);
    proxy.setSubagent({ provider: restored, model: backend.subagentModel });
    assert.equal((await send(proxy.subagentModel)).status, 200);
    assert.equal(child.requests.length, 1);
    assert.equal(child.requests[0].model, "child-model");
    assert.equal((await send("main-model")).status, 200);
    assert.equal(main.requests.length, 2);
  });
