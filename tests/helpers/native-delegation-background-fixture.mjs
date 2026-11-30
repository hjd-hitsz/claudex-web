import assert from "node:assert/strict";
import { createServer } from "node:http";
import { messagesServer } from "./claude-messages-server.mjs";

export const assignmentLabels = { A: "并行甲", B: "并行乙" };
const sourceMarker = "SIDEBAR_DELEGATION_SOURCE";
export const codexShell = [
  'printf "CODEX_PID=%s\\n" "$$"',
  'for i in {1..400}; do [ -f "release-$$" ] && exit 0; sleep 0.2; done',
].join("; ");

const delegationInput = (letter) => ({
  request: "SIDEBAR_EXECUTOR_" + letter,
  request_id: "sidebar-" + letter,
  scope: "implementation",
  taskSummary: assignmentLabels[letter],
});

function job(prompt) {
  const child = /SIDEBAR_CHILD_([AB])/.exec(prompt);
  if (child) return { letter: child[1], child: true };
  const executor = /SIDEBAR_EXECUTOR_([AB])/.exec(prompt);
  return executor && { letter: executor[1], child: false };
}

function userText(messages) {
  return messages
    .filter(({ role }) => role === "user")
    .flatMap(({ content }) =>
      Array.isArray(content) ? content.map(({ text }) => text || "") : content,
    )
    .join("\n");
}

export async function createNativeDelegationModels(evidence) {
  function record(backend, tool, id, input) {
    evidence.modelCalls.push({ backend, tool, id, input });
  }
  let sequence = 0;
  const codex = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") return res.writeHead(404).end();
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    const body = JSON.parse(Buffer.concat(chunks));
    const input = body.input || [];
    const prompt = userText(input);
    const history = JSON.stringify(input);
    const tools = (body.tools || []).flatMap(
      (tool) =>
        tool.tools?.map((child) => ({ ...child, namespace: tool.name })) || [
          tool,
        ],
    );
    const id = "response-" + ++sequence;
    let item;
    function call(name, call_id, args) {
      const tool = tools.find((tool) => tool.name === name);
      assert(tool, name + " missing from Codex tool catalogue");
      record("codex", name, call_id, args);
      return {
        id: "fc_" + call_id,
        type: "function_call",
        name: tool.name,
        namespace: tool.namespace,
        call_id,
        arguments: JSON.stringify(args),
      };
    }
    const target = job(prompt);
    if (evidence.modelRequests.length < 80)
      evidence.modelRequests.push({
        backend: "codex",
        model: body.model,
        source: prompt.includes(sourceMarker),
        target,
        tools: tools.map(({ name }) => name),
      });
    if (body.text?.format?.type === "json_schema") {
      item = message('{"title":"双向委派终端验收"}');
    } else if (target && !history.includes("shared-shell")) {
      item = call("exec_command", "shared-shell", {
        cmd: codexShell,
        yield_time_ms: 1000,
        login: false,
      });
    } else if (target && !target.child && !history.includes("spawn-sidebar")) {
      item = call("spawn_agent", "spawn-sidebar", {
        task_name: "sidebar-" + target.letter,
        fork_turns: "none",
        message: "SIDEBAR_CHILD_" + target.letter,
      });
    } else if (!target && prompt.includes(sourceMarker)) {
      const letter = ["A", "B"].find(
        (letter) => !history.includes("delegate-sidebar-" + letter),
      );
      if (letter && tools.some(({ name }) => name === "delegate_task"))
        item = call(
          "delegate_task",
          "delegate-sidebar-" + letter,
          delegationInput(letter),
        );
    }
    item ??= message("SIDEBAR_CODEX_TURN_DONE");
    function message(text) {
      return {
        id: "message-" + id,
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      };
    }
    const response = {
      id,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response },
      ]
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
    );
  });
  await new Promise((resolve) => codex.listen(0, "127.0.0.1", resolve));

  const claude = await messagesServer((body) => {
    const messages = body.messages || [];
    const prompt = userText(messages);
    const history = JSON.stringify(messages);
    const target = job(prompt);
    const tools = new Set(body.tools?.map(({ name }) => name));
    if (evidence.modelRequests.length < 80)
      evidence.modelRequests.push({
        backend: "claude",
        model: body.model,
        source: prompt.includes(sourceMarker),
        target,
        tools: [...tools],
      });
    const suffix = target
      ? target.letter + (target.child ? "_child" : "_root")
      : "";
    const bashId = "toolu_sidebar_bash_" + suffix;
    const agentId = "toolu_sidebar_agent_" + suffix;
    function call(name, id, input) {
      assert(tools.has(name), name + " missing from Claude tool catalogue");
      record("claude", name, id, input);
      return [{ type: "tool_use", id, name, input }];
    }
    if (
      target &&
      tools.has("Bash") &&
      !history.includes(bashId) &&
      !history.includes("task-notification")
    ) {
      const marker = `CLAUDE_${target.letter}_${target.child ? "CHILD" : "ROOT"}`;
      return call("Bash", bashId, {
        description: "同名终端",
        command: `printf '${marker}\\n'; for i in $(seq 1 400); do [ -f release-${marker} ] && exit 0; sleep 0.2; done`,
        run_in_background: true,
      });
    }
    if (
      target &&
      !target.child &&
      tools.has("Agent") &&
      !history.includes(agentId) &&
      !history.includes("task-notification")
    )
      return call("Agent", agentId, {
        description: "子代理" + target.letter,
        subagent_type: "general-purpose",
        prompt: "SIDEBAR_CHILD_" + target.letter,
      });
    const name = "mcp__claudex_conversation__delegate_task";
    if (!target && prompt.includes(sourceMarker) && tools.has(name)) {
      const letter = ["A", "B"].find(
        (letter) => !history.includes("toolu_sidebar_delegate_" + letter),
      );
      if (letter)
        return call(
          name,
          "toolu_sidebar_delegate_" + letter,
          delegationInput(letter),
        );
    }
    return [{ type: "text", text: "SIDEBAR_CLAUDE_TURN_DONE" }];
  });
  return {
    sourceMarker,
    codexUrl: "http://127.0.0.1:" + codex.address().port + "/v1",
    claudeUrl: claude.url,
    async close() {
      codex.closeAllConnections();
      await Promise.all([
        new Promise((resolve) => codex.close(resolve)),
        claude.close(),
      ]);
    },
  };
}
