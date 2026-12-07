// Synthetic ACP CLI: all persistence and HTTP requests stay in the fixture root.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
const root = resolve(process.env.GEMINI_BUDGET_FIXTURE_ROOT || "/invalid");
if (!resolve(process.env.HOME).startsWith(root + "/"))
  throw new Error("Fixture HOME must be isolated");
const profile = join(process.env.HOME, ".gemini/antigravity-cli");
const version = "1.5.25";
if (process.argv.includes("--version")) {
  console.log(version);
  process.exit();
}
if (process.argv[2] === "usage") {
  console.log(
    JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
  );
  process.exit();
}
if (process.argv.includes("--settings")) {
  const settings = JSON.parse(
    process.argv[process.argv.indexOf("--settings") + 1],
  );
  const child = spawn(settings.statusLine.command, {
    shell: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end(
    JSON.stringify({ email: "budget@fixture.invalid", agent_state: "idle" }),
  );
  setInterval(() => {}, 1000);
} else {
  const mcpChildren = new Map();
  const send = (p) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...p }) + "\n");
  const event = (sessionId, update) =>
    send({ method: "session/update", params: { sessionId, update } });
  const configuration = [
    {
      id: "model",
      category: "model",
      currentValue: "fixture-model",
      options: [{ value: "fixture-model", name: "Fixture model" }],
    },
  ];
  const varint = (n) => {
    const b = [];
    do {
      const v = n % 128;
      n = Math.floor(n / 128);
      b.push(v + (n ? 128 : 0));
    } while (n);
    return Buffer.from(b);
  };
  const field = (id, value) => {
    const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return Buffer.concat([varint(id * 8 + 2), varint(b.length), b]);
  };
  const stamp = () =>
    Buffer.concat([
      varint(8),
      varint(Math.floor(Date.now() / 1000)),
      varint(16),
      varint((Date.now() % 1000) * 1e6),
    ]);
  const dbPath = (id) => join(profile, "conversations", id + ".db");
  function summary(id, idle) {
    const db = new DatabaseSync(join(profile, "conversation_summaries.db"));
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT DEFAULT '', preview TEXT, step_count INTEGER,
      last_modified_time DATETIME, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT,
      agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, battle_id TEXT,
      winning_conversation_id TEXT, not_fully_idle NUMERIC, killed NUMERIC,
      last_user_input_time DATETIME, last_user_input_step_index INTEGER, app_data_dir TEXT,
      raw_summary BLOB, group_id TEXT)`);
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id,agent_name,app_data_dir,status,not_fully_idle) VALUES (?,'default','antigravity-cli',?,?) ON CONFLICT(conversation_id) DO UPDATE SET status=excluded.status,not_fully_idle=excluded.not_fully_idle",
    ).run(
      id,
      idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      idle ? 0 : 1,
    );
    db.close();
  }
  function create(id) {
    mkdirSync(join(profile, "conversations"), { recursive: true });
    const db = new DatabaseSync(dbPath(id));
    db.exec(
      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,metadata BLOB,step_payload BLOB,task_details BLOB)",
    );
    db.close();
    mkdirSync(join(profile, "brain", id, ".system_generated/logs"), {
      recursive: true,
    });
    summary(id, true);
  }
  function append(id, runId, type, body) {
    const db = new DatabaseSync(dbPath(id));
    const index = db
      .prepare("SELECT coalesce(max(idx),-1)+1 AS n FROM steps")
      .get().n;
    const meta = Buffer.concat([
      field(1, stamp()),
      field(8, stamp()),
      field(12, runId),
      field(20, Buffer.concat([field(1, id), field(4, id)])),
    ]);
    const payload =
      type === 14
        ? field(19, field(2, body.content))
        : field(20, field(1, body.content));
    db.prepare("INSERT INTO steps VALUES (?,?,3,0,?,?,?)").run(
      index,
      type,
      meta,
      payload,
      Buffer.alloc(0),
    );
    db.close();
    appendFileSync(
      join(profile, "brain", id, ".system_generated/logs/transcript.jsonl"),
      JSON.stringify({
        step_index: index,
        status: "DONE",
        created_at: new Date().toISOString(),
        ...body,
      }) + "\n",
    );
  }
  async function hook(id, name, patch = {}) {
    const hooks = JSON.parse(
      readFileSync(join(process.cwd(), ".agents/hooks.json"), "utf8"),
    );
    const h = hooks["claudex-goal"]?.[name]?.[0];
    if (!h) return {};
    const command = h.command ?? h.hooks[0].command;
    return new Promise((resolve, reject) => {
      const child = spawn(command, {
        shell: true,
        stdio: ["pipe", "pipe", "inherit"],
      });
      let output = "";
      child.stdout.on("data", (b) => {
        output += b;
      });
      child.on("error", reject);
      child.on("close", () => resolve(JSON.parse(output || "{}")));
      child.stdin.end(
        JSON.stringify({
          conversationId: id,
          rootConversationId: id,
          hookEventName: name,
          ...patch,
        }),
      );
    });
  }
  const cancelled = new Set();
  async function request(method, p) {
    if (method === "initialize")
      return {
        protocolVersion: 1,
        agentInfo: { version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
      };
    if (["session/new", "session/resume", "session/load"].includes(method)) {
      const sessionId = p.sessionId || randomUUID();
      create(sessionId);
      if (p.mcpServers?.[0]) {
        const spec = p.mcpServers[0];
        const child = spawn(spec.command, spec.args, {
          stdio: ["pipe", "pipe", "inherit"],
        });
        mcpChildren.set(sessionId, child);
        createInterface({ input: child.stdout }).on("line", (line) => {
          const packet = JSON.parse(line);
          if (packet.id === 1)
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/list",
                params: {},
              }) + "\n",
            );
        });
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26" },
          }) + "\n",
        );
      }
      event(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [],
      });
      return { sessionId, configOptions: configuration };
    }
    if (method === "session/cancel") {
      cancelled.add(p.sessionId);
      return {};
    }
    if (method === "session/close") {
      mcpChildren.get(p.sessionId)?.kill();
      mcpChildren.delete(p.sessionId);
      return {};
    }
    if (method !== "session/prompt") return {};
    const id = p.sessionId,
      runId = randomUUID();
    cancelled.delete(id);
    summary(id, false);
    append(id, runId, 14, {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: p.prompt.map((b) => b.text ?? "").join(" "),
    });
    let terminal = false;
    for (let count = 0; count < 20 && !cancelled.has(id); count++) {
      if (
        (await hook(id, "PreInvocation")).terminationBehavior === "terminate"
      ) {
        terminal = true;
        break;
      }
      const endpoint = new URL(process.env.GEMINI_BUDGET_FIXTURE_ENDPOINT);
      if (endpoint.hostname !== "127.0.0.1")
        throw new Error("Fixture model must be loopback");
      const result = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: "Bearer synthetic-budget-token" },
        body: JSON.stringify({
          nativeId: id,
          runId,
          prompt: p.prompt.map((b) => b.text ?? "").join("\n"),
        }),
      }).then((r) => r.json());
      append(id, runId, 15, {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        content: result.text,
        input_tokens: result.input,
        output_tokens: result.output,
        cache_read_tokens: result.cache,
        thought_tokens: result.thought,
      });
      event(id, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: result.text },
      });
      if (
        (await hook(id, "PostInvocation")).terminationBehavior === "terminate"
      ) {
        terminal = true;
        break;
      }
      summary(id, true);
      if (
        (
          await hook(id, "Stop", {
            terminationReason: "NO_TOOL_CALL",
            fullyIdle: true,
          })
        ).decision !== "continue"
      )
        break;
      summary(id, false);
    }
    summary(id, true);
    if (terminal || cancelled.has(id))
      await hook(id, "Stop", {
        terminationReason: "TERMINAL_CUSTOM_HOOK",
        fullyIdle: true,
      });
    return { stopReason: cancelled.has(id) ? "cancelled" : "end_turn" };
  }
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const p = JSON.parse(line);
      if (p.id === undefined || !p.method) return;
      request(p.method, p.params ?? {}).then(
        (result) => send({ id: p.id, result }),
        (e) => send({ id: p.id, error: { code: -32000, message: e.message } }),
      );
    })
    .on("close", () => {
      for (const child of mcpChildren.values()) child.kill();
    });
}
