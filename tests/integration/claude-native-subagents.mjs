import assert from "node:assert/strict";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { messagesServer } from "../helpers/claude-messages-server.mjs";
import { providerRuntimeEnvironment } from "../../server/src/backends/claude/provider-environment.mjs";
import { createSessionReader } from "../../server/src/backends/claude/history.mjs";
import { historyTurns } from "../../server/src/backends/claude/messages.mjs";
import {
  recoverAgents,
  agentTurns,
} from "../../server/src/backends/claude/agent-history.mjs";
import { createBackgroundTasks } from "../../server/src/backends/claude/background-tasks.mjs";

const root = await mkdtemp(join(tmpdir(), "claude-native-subagents-"));
const cwd = join(root, "workspace"),
  dataDir = join(root, "config");
await mkdir(cwd);
const toolId = "native-child-task-proof";
let sent = false;
let childBash = false;
const service = await messagesServer((request) => {
  const text = JSON.stringify(request.messages);
  if (text.includes(toolId))
    return [{ type: "text", text: "PARENT_NATIVE_ANSWER_PROOF" }];
  if (text.includes("CHILD_NATIVE_TASK_PROOF")) {
    if (!childBash) {
      childBash = true;
      return [
        {
          type: "tool_use",
          id: "subagent-shell-proof",
          name: "Bash",
          input: {
            command: "printf CHILD_TERMINAL_OUTPUT; sleep 3",
            description: "Child terminal proof",
            run_in_background: true,
          },
        },
      ];
    }
    return [{ type: "text", text: "CHILD_NATIVE_ANSWER_PROOF" }];
  }
  if (!sent && request.tools?.some((tool) => tool.name === "Agent")) {
    sent = true;
    return [
      {
        type: "tool_use",
        id: toolId,
        name: "Agent",
        input: {
          description: "Native child proof",
          subagent_type: "general-purpose",
          prompt: "CHILD_NATIVE_TASK_PROOF: report the proof marker only.",
        },
      },
    ];
  }
  return [{ type: "text", text: "Auxiliary response" }];
});
const backend = {
  executable: process.env.CLAUDE_EXECUTABLE || "claude",
  dataDir,
};
const provider = {
  id: "fixture",
  protocol: "messages_compatible",
  baseUrl: service.url,
  apiKey: "test-token",
  models: ["fixture-model"],
};
const id = randomUUID(),
  messages = [];
let native;
const sessions = { [id]: { id, cwd } };
const background = createBackgroundTasks({
  storage: { read: async () => ({ sessions }) },
  save: async (threadId, update) => {
    sessions[threadId] = update(sessions[threadId]);
  },
  emit: () => {},
});
const list = background.handlers.get("thread/backgroundTasks/list");
let childTerminal;
const finished = Promise.withResolvers();
const prompt = (async function* () {
  yield {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: "Delegate the native child proof to a general-purpose agent.",
    },
  };
  await finished.promise;
})();
try {
  native = query({
    prompt,
    options: {
      cwd,
      env: providerRuntimeEnvironment(provider, backend),
      pathToClaudeCodeExecutable: backend.executable,
      sessionId: id,
      model: "fixture-model",
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      persistSession: true,
      forwardSubagentText: true,
      systemPrompt: { type: "preset", preset: "claude_code" },
      settingSources: [],
    },
  });
  for await (const message of native) {
    messages.push(message);
    await background.event(id, message, {
      query: native,
      lastTurnId: "fixture-turn",
    });
    if (
      message.subtype === "task_started" &&
      message.task_type === "local_bash"
    ) {
      assert.ok(message.parent_task_id);
      childTerminal = (await list({ threadId: id })).tasks.find(
        ({ id }) => id === message.task_id,
      );
      assert.deepEqual(childTerminal?.owner, {
        kind: "agent",
        id: message.parent_task_id,
        label: "Native child proof",
      });
      const { status } = await background.handlers.get(
        "thread/backgroundTasks/read",
      )({
        threadId: id,
        taskId: childTerminal.id,
      });
      assert.equal(status, "running");
    }
    if (
      message.subtype === "task_notification" &&
      message.task_id === childTerminal?.id
    )
      finished.resolve();
  }
  assert.ok(childTerminal, "the native subagent starts a real shell task");
  assert.deepEqual((await list({ threadId: id })).tasks, []);
  assert.ok(sent, "the parent makes a real Agent tool call");
  const result = messages.findLast((message) => message.type === "result");
  assert.equal(result?.is_error, false, JSON.stringify(result));
  const readSession = createSessionReader({ dataDir });
  const ids = await readSession("listSubagents", id, { dir: cwd });
  assert.equal(ids.length, 1, JSON.stringify(messages));
  const records = await readSession("getSessionMessages", id, { dir: cwd });
  const child = await readSession("getSubagentMessages", id, ids[0], {
    dir: cwd,
  });
  assert.equal(child[0].parent_tool_use_id, toolId);
  assert.ok(
    JSON.stringify(child[0].message.content).includes(
      "CHILD_NATIVE_TASK_PROOF",
    ),
  );
  assert.ok(
    JSON.stringify(child).includes("CHILD_NATIVE_ANSWER_PROOF"),
    JSON.stringify({
      child,
      requests: service.requests.map((request) => ({
        tools: request.tools?.map((tool) => tool.name),
        last: request.messages?.at(-1),
      })),
    }),
  );
  const turns = historyTurns(records);
  const history = await readSession("getSessionHistory", id, { dir: cwd });
  const agents = recoverAgents({ id, cwd }, turns, history.agents);
  const key = `agent/${id}/${ids[0]}`;
  assert.equal(agents[key].toolUseId, toolId);
  assert.match(agents[key].prompt, /CHILD_NATIVE_TASK_PROOF/);
  assert.ok(
    turns.some((turn) => turn.items.some((item) => item.agentThreadId === key)),
  );
  const childTurns = agentTurns(child);
  assert.equal(childTurns[0].items[0].authorLabel, "主代理");
  console.log(
    JSON.stringify({
      operation: "native Agent + SDK subagent history",
      agentId: ids[0],
      toolId,
      initialTask: true,
      nativeAnswer: true,
      childMessages: child.length,
      terminalOwner: childTerminal.owner,
      terminalRemovedAfterExit: true,
    }),
  );
} finally {
  finished.resolve();
  native?.close();
  await service.close();
  await rm(root, { recursive: true, force: true });
}
