import { readPromptSections } from "../../prompts.mjs";
import { createClaudeAccount } from "./account.mjs";
import { configuredTokenUsage } from "./token-usage.mjs";
import { isClaudeCompaction } from "./compaction-count.mjs";
import { createClaudeCatalogue } from "./catalogue.mjs";
import { createClaudeSessions } from "./sessions.mjs";
import { createProductMethods } from "../../bridge/product-methods.mjs";
import { assertConversationOperation } from "../../bridge/conversation-policy.mjs";
import { claudeCapabilities } from "../../../../shared/backend-capabilities.mjs";
import { createClaudeSessionIndex } from "./session-index.mjs";
import { createClaudeSessionNames } from "./session-names.mjs";
import { createSessionReader, page } from "./history.mjs";
import { createClaudeRuntime } from "./runtime.mjs";
import { createCompactions } from "../../compaction.mjs";
import { createWorkspace } from "../../workspace/service.mjs";
import { claudeConversationAdapter } from "./conversation-adapter.mjs";
import { removeQueuedInput } from "./conversation-input.mjs";

export function createClaudeAdapter({
  backend,
  config,
  send,
  broadcast,
  providers,
  workspace: sharedWorkspace,
  readSubagentSettings,
  readSecretaryRole,
  readLegacyDelegationMode,
  callConversationTool,
  storage = createClaudeSessionIndex(backend.stateDir),
}) {
  const readSession = createSessionReader(backend);
  const questions = new Map();
  const compactions = createCompactions(broadcast);
  const workspace = sharedWorkspace || createWorkspace({ broadcast });
  const notify = (method, params) => broadcast({ method, params });
  const names = createClaudeSessionNames({
    storage,
    readSession,
    notify,
  });
  const runtime = createClaudeRuntime({
    backend,
    storage,
    providers,
    broadcast,
    compactions,
    questions,
    observeTranscript: names.observe,
    syncManualName: names.syncManual,
    async observeMessage(threadId, message) {
      if (!isClaudeCompaction(message)) return;
      try {
        const compactCount = await sessions.compactCount(threadId);
        notify("thread/tokenUsage/updated", {
          threadId,
          turnId: runtime.running.get(threadId)?.turn.id,
          compactCount,
        });
      } catch (error) {
        console.error("读取 Claude 上下文压缩次数失败", error.message);
      }
    },
    readSubagentSettings,
    readSecretaryRole,
    readLegacyDelegationMode,
    callConversationTool,
  });
  const catalogue = createClaudeCatalogue({
    backend,
    providers,
    queries: runtime.queries,
  });
  const account = createClaudeAccount({
    backend,
    providers,
    catalogue,
    queries: runtime.queries,
  });
  const methods = createProductMethods({
    config,
    projectModelsDirectory: backend.stateDir,
    checkCompaction: (threadId) => compactions.entries.get(threadId) || null,
    readAgentMessages: (threadId) =>
      sessions.request("lan/agents/messages", { threadId }),
    call: dispatch,
    activeTurns: runtime.running,
    activeThreads: runtime.running,
    broadcast,
  });
  const { files } = methods;
  let ready = false,
    version = "",
    error = null;
  function state() {
    return {
      method: "lan/state",
      params: {
        ready,
        runtimeVersion: version,
        error,
        questions: [...questions.values()].map((q) => q.question),
        internalCommands: [...runtime.queries]
          .filter(([, process]) => process.commands.busy)
          .map(([id]) => id),
        activeTurns: Object.fromEntries(
          [...runtime.running]
            .filter(([, r]) => r.turn)
            .map(([id, r]) => [id, r.turn.id]),
        ),
        executionStatuses: Object.fromEntries(
          [...runtime.running]
            .filter(([, run]) => run.status)
            .map(([id, run]) => [id, run.status]),
        ),
        compactions: Object.fromEntries(compactions.entries),
        terminals: sharedWorkspace ? {} : workspace.snapshot(),
        undoneFiles: [...files.undoneFiles.values()],
      },
    };
  }
  const assertReady = () => {
    if (!ready) throw new Error(error || "Claude Code 尚未就绪");
  };
  const sessions = createClaudeSessions({
    config,
    storage,
    readSession,
    runtime,
    compactions,
    notify,
    assertReady,
    names,
    readLegacyDelegationMode,
    readTokenUsage: async (session) =>
      configuredTokenUsage(
        session,
        (await providers.list(backend.id)).find(
          (provider) => provider.id === session.providerId,
        ),
      ),
  });
  const { session, update } = sessions;
  async function dispatch(method, p) {
    const offline = methods.offline.get(method);
    if (offline) return offline(p);
    const online = methods.online.get(method);
    if (online) {
      assertReady();
      return online(p);
    }
    assertConversationOperation(method, {
      compacting: compactions.busy(p.threadId),
      undoing: files.undoing.has(p.threadId),
      active: runtime.running.has(p.threadId),
    });
    if (sessions.handles(method)) return sessions.request(method, p);
    if (method === "fuzzyFileSearch") {
      const context = p.threadId ? await session(p.threadId) : p;
      const results = await Promise.all(
        (p.roots || [context.cwd || config.defaultCwd]).map((cwd) =>
          catalogue.fileSuggestions({
            cwd,
            query: p.query,
            providerId: p.providerId ?? context.providerId ?? "",
            threadId: p.threadId,
          }),
        ),
      );
      return { files: results.flatMap((result) => result.files) };
    }
    const handler =
      runtime.goals.handlers.get(method) || runtime.tasks.handlers.get(method);
    if (handler) return handler(p);
    if (method === "review/start") {
      if (p.target?.type !== "uncommittedChanges")
        throw new Error("请选择未提交的项目变更");
      if (!ready) throw new Error(error || "Claude Code 尚未就绪");
      if (runtime.running.has(p.threadId) || compactions.busy(p.threadId))
        throw new Error("请等待当前任务结束后审查代码");
      return runtime.enqueue(p.threadId, {
        input: [
          {
            type: "text",
            text: readPromptSections("backends/claude/execution.md")(
              "reviewRequest",
            ),
          },
        ],
        review: true,
      });
    }
    if (method === "fs/readFile") {
      const context = p.threadId ? await session(p.threadId) : p;
      return catalogue.readFile(
        {
          cwd: context.cwd || config.defaultCwd,
          providerId: p.providerId ?? context.providerId ?? "",
          threadId: p.threadId,
        },
        p.path,
      );
    }
    if (workspace.handles(method)) return workspace.request(method, p);
    if (["account/read", "account/rateLimits/read"].includes(method)) {
      const context = p.threadId ? await session(p.threadId) : p;
      const params = {
        ...p,
        cwd: context.cwd || config.defaultCwd,
        providerId: p.providerId ?? context.providerId ?? "",
      };
      return method === "account/read"
        ? account.read(params)
        : account.rateLimits(params);
    }
    if (method === "config/read") {
      const context = p.threadId ? await session(p.threadId) : p;
      const settings = await catalogue.settings({
        cwd: context.cwd || config.defaultCwd,
        providerId: p.providerId ?? context.providerId ?? "",
        threadId: p.threadId,
      });
      return {
        config: {
          model: settings.applied.model,
          model_reasoning_effort: settings.applied.effort,
        },
      };
    }
    if (method === "model/list" && p.nativeSubscriptionOnly === true)
      return catalogue.subscriptionModels(p.cwd || config.defaultCwd);
    if (
      [
        "model/list",
        "mcpServerStatus/list",
        "plugin/installed",
        "skills/list",
      ].includes(method)
    ) {
      const context = p.threadId ? await session(p.threadId) : p;
      const cwd = context.cwd || config.defaultCwd;
      const directory = {
        cwd,
        providerId: p.providerId ?? context.providerId ?? "",
        threadId: p.threadId,
      };
      if (method === "plugin/installed") {
        const plugins = await catalogue.readPlugins({
          ...directory,
          version,
          refresh: p.refresh === true,
        });
        return { marketplaces: [{ name: "Claude Code", plugins }] };
      }
      const data = await catalogue.read(directory);
      if (method === "model/list")
        return { data: data.models, nextCursor: null };
      if (method === "mcpServerStatus/list") return page(data.mcp, p);
      const directories = await Promise.all(
        (p.cwds || [cwd]).map(async (directory) => ({
          cwd: directory,
          skills: (
            await catalogue.skills({
              cwd: directory,
              providerId: p.providerId ?? context.providerId ?? "",
              threadId: p.threadId,
            })
          ).map((skill) => ({ ...skill, native: true })),
        })),
      );
      return {
        commands: [
          ...data.commands,
          ...directories
            .flatMap((entry) => entry.skills)
            .filter(
              (skill) =>
                !data.commands.some((command) => command.name === skill.name),
            ),
        ],
        agents: data.agents,
        data: directories,
      };
    }
    if (
      method === "turn/start" ||
      method === "turn/steer" ||
      method === "thread/compact/start"
    ) {
      if (!ready) throw new Error(error || "Claude Code 尚未就绪");
      if (method === "turn/steer") return runtime.steer(p.threadId, p);
      const result = await runtime.enqueue(
        p.threadId,
        p,
        method === "thread/compact/start",
      );
      return method === "turn/start" ? result : {};
    }
    if (method === "turn/interrupt") return runtime.interrupt(p.threadId);
    if (method === "lan/inputQueue/list")
      return { entries: (await session(p.threadId)).queue || [] };
    if (method === "lan/inputQueue/retry") {
      const s = await session(p.threadId);
      if (!s.queue?.some((q) => q.id === p.id))
        throw new Error("排队输入已结束");
      await update(p.threadId, {
        queue: s.queue.map((q) =>
          q.id === p.id ? { ...q, status: "queued" } : q,
        ),
      });
      runtime.resumeQueue(p.threadId);
      return {};
    }
    if (method === "lan/inputQueue/cancel") {
      await storage.update((data) => ({
        ...data,
        sessions: {
          ...data.sessions,
          [p.threadId]: data.sessions[p.threadId].queue?.some(
            (q) => q.id === p.id,
          )
            ? removeQueuedInput(
                data.sessions[p.threadId],
                p.id,
                "目标会话已取消排队输入。",
              )
            : data.sessions[p.threadId],
        },
      }));
      notify("lan/inputQueue/updated", { threadId: p.threadId });
      return {};
    }
    throw new Error(`Claude Code 暂不支持此操作：${method}`);
  }
  return {
    backgroundTaskOccupancy: runtime.tasks.occupancy,
    conversationManager: claudeConversationAdapter({
      storage,
      runtime,
      questions,
      compactions,
      files,
      readSession,
      assertReady,
    }),
    capabilities: claudeCapabilities,
    workspaceOwner: "bridge",
    state,
    releaseClient() {},
    releaseUnusedThreads() {
      runtime
        .releaseUnusedThreads()
        .catch((error) => console.error("Claude Code 空闲会话释放失败", error));
    },
    get ready() {
      return ready;
    },
    async connect() {
      try {
        version = await runtime.check();
        await runtime.recover();
        await names.syncPending((id) => runtime.running.has(id));
        for (const [id, s] of Object.entries((await storage.read()).sessions))
          if (s.compaction) {
            const entry = ["starting", "running"].includes(s.compaction.status)
              ? {
                  ...s.compaction,
                  status: "interrupted",
                  completedAt: Date.now() / 1000,
                }
              : s.compaction;
            compactions.entries.set(id, entry);
          }
        ready = true;
      } catch (e) {
        error = e.message;
      }
      broadcast(state());
    },
    async receive(client, message) {
      if (!message.method) {
        const q = questions.get(String(message.id));
        if (q) {
          questions.delete(String(message.id));
          if (q.permission) {
            q.resolve(
              message.result?.optionId === "allow" && !message.error
                ? { behavior: "allow", updatedInput: q.input }
                : { behavior: "deny", message: "用户拒绝操作" },
            );
            notify("serverRequest/resolved", {
              requestId: message.id,
              threadId: q.threadId,
            });
            return;
          }
          const answers = Object.fromEntries(
            q.input.questions.flatMap((question, index) => {
              const values = message.result?.answers?.[index]?.answers;
              return values?.length
                ? [[question.question, values.join(", ")]]
                : [];
            }),
          );
          q.resolve(
            message.error
              ? { behavior: "deny", message: message.error.message }
              : { behavior: "allow", updatedInput: { ...q.input, answers } },
          );
          notify("serverRequest/resolved", {
            requestId: message.id,
            threadId: q.threadId,
          });
        }
        return;
      }
      try {
        send(client, {
          id: message.id,
          result: await dispatch(message.method, message.params || {}),
        });
      } catch (e) {
        send(client, {
          id: message.id,
          error: { code: -32000, message: e.message },
        });
      }
    },
    close() {
      ready = false;
      sessions.close();
      readSession.close?.();
      names.close();
      account.close();
      catalogue.close();
      runtime.close();
      if (!sharedWorkspace) workspace.close();
    },
  };
}
