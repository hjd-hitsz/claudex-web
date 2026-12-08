import { agyConversationServerName } from "./conversation-delivery.mjs";
import { createNativeExecution } from "./native-execution.mjs";
import { consumeInitialAcpUsage } from "./acp-initial-usage.mjs";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpClient } from "./acp-client.mjs";
import {
  acpCapabilities,
  requireAcpCapabilities,
} from "./acp-capabilities.mjs";
import { createAgyTurns } from "./acp-turns.mjs";
import { acpCommands, applyAcpUpdate } from "./acp-events.mjs";
import { applyAcpSelection, updateAcpConfiguration } from "./acp-models.mjs";
import { createAgyCompactions } from "./compactions.mjs";
import { createAcpBootstrap } from "./acp-bootstrap.mjs";
import { nowSeconds } from "./session-store.mjs";
import { savedAgyAgent } from "./native-agent.mjs";
import { restoreAgyToolResults } from "./tmp_function/history-tool-results.mjs";
import { createAgySessionCompaction } from "./tmp_function/session-compact.mjs";

const mcp = fileURLToPath(new URL("./delegation-mcp.mjs", import.meta.url));
const capable = (response, key) =>
  response.agentCapabilities?.sessionCapabilities?.[key];

export function createAcpSessions({
  store,
  getBackend,
  socket,
  execution,
  emit,
  createClient = createAcpClient,
  readAgent = savedAgyAgent,
  readCheckpoint,
  goalRuntime,
}) {
  const entries = new Map();
  const identities = new Map();
  const tokens = new Map();
  const active = new Map();
  const pending = new Map();
  const rewriting = new Set();
  const native = createNativeExecution({
    store,
    active,
    pending,
    entries,
    emit,
  });
  const compactions = createAgyCompactions(readCheckpoint);
  let path;
  const launchDir = () => join(getBackend().stateDir, "launch");
  const readRole = () => "";
  const bootstrap = createAcpBootstrap({
    getBackend,
    spawn: (...args) => spawn(...args),
    initialize,
    launchDir,
    readRole,
    emit,
  });

  const spawn = (onUpdate, onRequest, onExit, agent) =>
    createClient({
      executable: path,
      agent,
      cwd: launchDir(),
      proxy: getBackend().proxy,
      onUpdate,
      onRequest,
      onExit,
    });
  async function initialize(client) {
    const result = await client.call("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "Claudex Web", version: "1" },
      clientCapabilities: { session: { compaction: {} } },
    });
    if (result?.protocolVersion !== 1)
      throw new Error(
        `Antigravity ACP 协议不匹配（Claudex：1，Antigravity：${result?.protocolVersion ?? "未报告"}）`,
      );
    identities.set(client, {
      version: result.agentInfo?.version || "未报告",
      pid: client.pid,
      executable: path,
    });
    client.exited?.finally(() => identities.delete(client));
    return result;
  }
  async function connect(executable) {
    path = executable;
    await mkdir(launchDir(), { recursive: true, mode: 0o700 });
    await goalRuntime?.().install(launchDir(), socket);
    return bootstrap.connect(executable);
  }
  async function commands(entry) {
    if (entry?.commands !== undefined) return entry.commands;
    const fallback = await bootstrap.catalogue();
    if (fallback.commands === undefined)
      throw new Error(
        fallback.catalogue.error || "Antigravity 未发布原生命令目录",
      );
    return entry?.commands ?? fallback.commands;
  }
  function discard(id, entry) {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    tokens.delete(entry.token);
    clearTimeout(entry.idle);
    entry.client.close();
  }
  function idle(id, entry) {
    clearTimeout(entry.idle);
    entry.idle = setTimeout(async () => {
      if (await native.canRelease(entry)) discard(id, entry);
      else if (entries.get(id) === entry) idle(id, entry);
    }, 300000);
    entry.idle.unref();
  }
  async function open(session, role) {
    const current = entries.get(session.id);
    if (current) {
      clearTimeout(current.idle);
      const entry = await current.open;
      if (role === undefined || entry.role === role) return entry;
      discard(session.id, entry);
      return open({ ...session, nativeId: entry.nativeId }, role);
    }
    const entry = {
      id: session.id,
      token: randomUUID(),
      nativeId: session.nativeId,
      created: !session.nativeId,
      opening: true,
      initialUsagePending: true,
      config: {},
      options: [],
    };
    tokens.set(entry.token, entry);
    entries.set(session.id, entry);
    const notify = (method, params) =>
      emit({ method, params: { threadId: session.id, ...params } });
    const earlyCommands = new Map();
    function setCommands(commands) {
      if (JSON.stringify(entry.commands) === JSON.stringify(commands)) return;
      entry.commands = commands;
      notify("lan/agy/commands", {});
    }
    entry.client = spawn(
      (method, p) => {
        if (entries.get(session.id) !== entry || method !== "session/update")
          return;
        const commands = acpCommands(p.update);
        if (p.sessionId !== entry.nativeId) {
          if (commands && !entry.nativeId)
            earlyCommands.set(p.sessionId, commands);
          return;
        }
        if (p.update.configOptions || p.update.currentModeId) {
          updateAcpConfiguration(entry, p.update);
          store
            .change((data) => {
              const current = data.sessions[session.id];
              if (current)
                current.mode =
                  entry.config.mode?.currentValue === "plan"
                    ? "plan"
                    : "default";
            })
            .catch(() => {});
          notify("thread/settings/updated", {
            threadSettings: {
              collaborationMode: {
                mode:
                  entry.config.mode?.currentValue === "plan"
                    ? "plan"
                    : "default",
              },
            },
          });
        }
        if (commands) setCommands(commands);
        const activity = active.get(session.id);
        if (consumeInitialAcpUsage(entry, activity, p.update)) return;
        if (activity?.entry === entry && activity.submitted) {
          if (p.update.sessionUpdate === "session_info_update")
            activity.title = p.update.title;
          if (!activity.compaction.update(p.update))
            applyAcpUpdate(activity, p.update, notify);
        } else if (
          [
            "tool_call",
            "tool_call_update",
            "agent_message_chunk",
            "agent_thought_chunk",
            "usage_update",
          ].includes(p.update.sessionUpdate)
        ) {
          native.late(entry, p.update);
        }
      },
      (method, params) => {
        const activity = active.get(session.id);
        if (
          entries.get(session.id) !== entry ||
          (!native.busy(session.id) &&
            (activity?.entry !== entry || !activity.submitted))
        )
          throw new Error("agy 原生会话当前没有已提交的轮次");
        return execution.acpRequest(entry, method, params);
      },
      () => {
        if (entries.get(session.id) !== entry) return;
        entries.delete(session.id);
        tokens.delete(entry.token);
        clearTimeout(entry.idle);
      },
    );
    entry.open = (async () => {
      const initialized = await initialize(entry.client);
      entry.capabilities = acpCapabilities(initialized);
      requireAcpCapabilities(
        entry.capabilities,
        ...(session.nativeId ? ["resume"] : []),
      );
      entry.role = role ?? (await readRole());
      const options = {
        cwd: session.cwd,
        ...(capable(initialized, "additionalDirectories") && {
          additionalDirectories: [launchDir()],
        }),
        mcpServers: [
          {
            name: agyConversationServerName,
            command: process.execPath,
            args: [mcp, socket, entry.token],
            env: [],
            _meta: { antigravity: { forceAllToolsEager: true } },
          },
        ],
        _meta: {
          antigravity: {
            eagerMcpServers: true,
          },
        },
      };
      const response = session.nativeId
        ? await entry.client.call("session/resume", {
            ...options,
            sessionId: session.nativeId,
          })
        : await entry.client.call("session/new", options);
      entry.nativeId = session.nativeId || response.sessionId;
      entry.opening = false;
      if (!entry.nativeId) throw new Error("agy 未返回原生会话 ID");
      if (earlyCommands.has(entry.nativeId))
        setCommands(earlyCommands.get(entry.nativeId));
      earlyCommands.clear();
      updateAcpConfiguration(entry, response);
      idle(session.id, entry);
      return entry;
    })().catch((error) => {
      discard(session.id, entry);
      throw error;
    });
    return entry.open;
  }

  async function prepareSession(session, role, activity) {
    const repair = false;
    let entry = await open(session, role);
    clearTimeout(entry.idle);
    if (entry.created) {
      // agy exposes the newly registered session MCP tool declarations after resume.
      try {
        await execution.prepareMcp(entry, activity);
        await entry.client.call("session/close", { sessionId: entry.nativeId });
      } finally {
        discard(session.id, entry);
      }
      entry = await open({ ...session, nativeId: entry.nativeId }, role);
      clearTimeout(entry.idle);
    }
    await execution.prepareMcp(entry, activity);
    return { entry, repair };
  }

  async function prepareHistory(session) {
    const { entry } = await prepareSession(session, await readRole(), {
      controller: new AbortController(),
    });
    await applyAcpSelection(entry, {}, session);
    idle(session.id, entry);
    return entry;
  }

  const { prompt, steer, cancelActive } = createAgyTurns({
    goalRuntime,
    active,
    entries,
    compactions,
    store,
    execution,
    emit,
    readRole,
    prepareSession,
    commands,
    toolResults,
    idle,
    native,
  });
  function toolResults(turns, nativeIds, options) {
    restoreAgyToolResults(turns, nativeIds, { ...options });
  }
  async function replace(session, record, input, blocks, accepted) {
    const id = session.id;
    pending.set(id, record.id);
    emit({ method: "lan/turnQueue/updated", params: { threadId: id } });
    cancelActive(id);
    try {
      await active.get(id)?.done;
      const current = store.session(await store.read(), id);
      if (pending.get(id) !== record.id) {
        if (accepted) throw new Error("待发送的 Antigravity 消息已取消");
        const turn = {
          ...record,
          status: "interrupted",
          completedAt: nowSeconds(),
        };
        await store.change((data) => store.session(data, id).turns.push(turn));
        for (const item of turn.items)
          emit({
            method: "item/completed",
            params: { threadId: id, turnId: turn.id, item },
          });
        emit({ method: "turn/completed", params: { threadId: id, turn } });
        return { turn };
      }
      return await prompt(current, record, input, blocks, accepted);
    } finally {
      if (pending.get(id) === record.id) pending.delete(id);
    }
  }
  async function replay(session) {
    const previous = entries.get(session.id);
    if (previous) discard(session.id, previous);
    const history = [];
    const client = spawn((method, p) => {
      if (method === "session/update" && p.sessionId === session.nativeId)
        history.push(p.update);
    });
    try {
      requireAcpCapabilities(
        acpCapabilities(await initialize(client)),
        "loadSession",
      );
      await client.call("session/load", {
        sessionId: session.nativeId,
        cwd: session.cwd,
        mcpServers: [],
      });
      return history;
    } finally {
      client.close();
    }
  }
  function discardSession(id) {
    const entry = entries.get(id);
    if (entry) discard(id, entry);
  }
  async function closeForHistory(id) {
    const entry = entries.get(id);
    if (!entry) return;
    try {
      await entry.open;
      if (!entry.client.closed && entry.capabilities.close)
        await entry.client.call("session/close", { sessionId: entry.nativeId });
    } finally {
      discard(id, entry);
      await entry.client.exited;
    }
  }
  return {
    identities: () => [...identities.values()],
    startupVersion: bootstrap.startupVersion,
    connect,
    open,
    prompt,
    steer,
    replace,
    replay,
    active,
    pending,
    rewriting,
    prepareHistory,
    toolResults,
    entries,
    tokens,
    catalogue: bootstrap.catalogue,
    commands: (id) => commands(entries.get(id)),
    promptCapabilities: bootstrap.promptCapabilities,
    capabilities: bootstrap.capabilities,
    compactions: compactions.entries,
    compact: createAgySessionCompaction({ prompt, compactions }),
    error: bootstrap.error,
    native,
    busy: (id) =>
      active.has(id) || pending.has(id) || rewriting.has(id) || native.busy(id),
    interrupt(id) {
      pending.delete(id);
      if (active.has(id)) {
        cancelActive(id);
        return;
      }
      const entry = entries.get(id);
      if (entry) {
        Promise.resolve(entry.open)
          .then(() =>
            entry.nativeId && !entry.client.closed
              ? entry.client.call("session/cancel", {
                  sessionId: entry.nativeId,
                })
              : undefined,
          )
          .catch(() => {})
          .finally(() => native.sync(entry));
        return;
      }
      native.refresh(id).catch(() => {});
    },
    cancelGoal(id) {
      const entry = entries.get(id);
      if (active.has(id)) cancelActive(id);
      else if (entry)
        entry.client
          .call("session/cancel", { sessionId: entry.nativeId })
          .catch(() => {});
    },
    discard: discardSession,
    closeForHistory,
    close() {
      for (const id of active.keys()) cancelActive(id);
      native.close();
      bootstrap.close();
      for (const [id, entry] of entries) discard(id, entry);
    },
  };
}
