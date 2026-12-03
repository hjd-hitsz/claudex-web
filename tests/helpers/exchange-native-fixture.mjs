import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import https from "node:https";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { DatabaseSync } from "node:sqlite";
import { messagesServer } from "./claude-messages-server.mjs";
import { createExchangeServiceClient } from "../../server/src/exchange/service-client.mjs";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { runtimeIdentity } from "../../server/src/conversation-manager/address.mjs";
import { callConversationGateway } from "../../server/src/conversation-manager/gateway-client.mjs";
import { stopExchangeFixture } from "./exchange-fixture.mjs";
import { shutdownBrowserClaudeWorker } from "./claude-worker-cleanup.mjs";
import { readConfig } from "../../server/src/config.mjs";

export async function until(read, name, ms = 35000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Exchange native verification timeout: " + name);
}

export async function exchangeNativeFixture({ systemd = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "exchange-native-"));
  console.log(JSON.stringify({ fixtureRoot: root, systemd }));
  const savedEnvironment = { ...process.env };
  const cwd = join(root, "workspace");
  await mkdir(resolve(".cache/exchange-stage2-continue"), { recursive: true });
  const home = await mkdtemp(
    join(resolve(".cache/exchange-stage2-continue"), "codex-home-"),
  );
  const bin = join(root, "bin");
  await Promise.all(
    [cwd, bin].map((directory) => mkdir(directory, { mode: 0o700 })),
  );
  if (!systemd) {
    await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
    process.env.PATH = bin + ":" + process.env.PATH;
  }
  process.env.XDG_RUNTIME_DIR = root;
  process.env.ANTHROPIC_API_KEY = "fixture";
  process.env.OPENAI_API_KEY = "fixture";
  process.env.CLAUDEX_BACKGROUND_TASKS_DIR = "";
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  const events = [],
    nativeRequests = [],
    proofs = {},
    gates = new Map();
  let networkRequests = 0,
    sequence = 0;
  function gate(name) {
    const entered = Promise.withResolvers(),
      resolve = entered.resolve;
    entered.resolve = () => {
      entered.value = true;
      resolve();
    };
    const entry = { entered, release: Promise.withResolvers() };
    gates.set(name, entry);
    return entry;
  }
  async function respondProvider(request, response) {
    if (request.url.startsWith("/probe-network")) {
      if (request.url.includes("sandbox")) networkRequests++;
      response.writeHead(200).end("reachable");
      return;
    }
    if (request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    let json = "";
    for await (const chunk of request) json += chunk;
    const body = JSON.parse(json),
      prompt = JSON.stringify(body.input),
      id = "fixture-" + ++sequence;
    const tools = (body.tools ?? []).flatMap(
      (entry) =>
        entry.tools?.map((child) => ({ ...child, namespace: entry.name })) ?? [
          entry,
        ],
    );
    const output = (call) =>
      body.input.find(
        (item) => item.type === "function_call_output" && item.call_id === call,
      );
    let item;
    if (body.text?.format?.type === "json_schema" || !tools.length) {
      item = {
        id: "title-" + sequence,
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: '{"title":"Exchange fixture"}' },
        ],
      };
    } else if (prompt.includes("CASE_RESEARCH")) {
      const tool = tools.find(({ name }) => name === "exec_command");
      assert(tool, "native research turn publishes exec_command");
      const write = output("sandbox-write"),
        network = output("sandbox-network");
      if (!write)
        item = {
          type: "function_call",
          name: tool.name,
          namespace: tool.namespace,
          call_id: "sandbox-write",
          arguments: JSON.stringify({
            cmd: "touch " + join(cwd, "codex-write-canary"),
            yield_time_ms: 1000,
            max_output_tokens: 1000,
          }),
        };
      else if (!network) {
        proofs.codexWrite = JSON.stringify(write);
        item = {
          type: "function_call",
          name: tool.name,
          namespace: tool.namespace,
          call_id: "sandbox-network",
          arguments: JSON.stringify({
            cmd:
              "curl --noproxy '*' --connect-timeout 2 -sS 'http://127.0.0.1:" +
              providers.address().port +
              "/probe-network?sandbox'",
            yield_time_ms: 1000,
            max_output_tokens: 1000,
          }),
        };
      } else proofs.codexNetwork = JSON.stringify(network);
    } else if (
      prompt.includes("CASE_APPROVAL") &&
      !output("approval-command")
    ) {
      const tool = tools.find(({ name }) => name === "exec_command");
      item = {
        type: "function_call",
        name: tool.name,
        namespace: tool.namespace,
        call_id: "approval-command",
        arguments: JSON.stringify({
          cmd: "touch " + join(cwd, "approval-canary"),
          yield_time_ms: 1000,
          max_output_tokens: 1000,
        }),
      };
    } else if (
      prompt.includes("CASE_CLAUDE_RESEARCH") &&
      !output("delegate-research")
    ) {
      const tool = tools.find(({ name }) => name === "ask_claude");
      assert(tool, "native secretary publishes ask_claude");
      item = {
        type: "function_call",
        name: tool.name,
        namespace: tool.namespace,
        call_id: "delegate-research",
        arguments: JSON.stringify({
          request: "CASE_CLAUDE_RESEARCH inspect the isolated fixture",
          request_id: "claude-research",
          scope: "research",
        }),
      };
    } else if (
      prompt.includes("CASE_DELEGATE") &&
      !output("delegate-fixture")
    ) {
      const tool = tools.find(({ name }) => name === "ask_claude");
      assert(tool, "native secretary publishes ask_claude");
      item = {
        type: "function_call",
        name: tool.name,
        namespace: tool.namespace,
        call_id: "delegate-fixture",
        arguments: JSON.stringify({
          request: "CASE_DELEGATE_EXEC return isolated result",
          request_id: "web-exit-delegation",
          scope: "research",
        }),
      };
    }
    if (
      prompt.includes("Claudex 委派执行结果") &&
      prompt.includes("CLAUDE_DONE_MARKER")
    )
      proofs.returnObservedAt = Date.now();
    const active = [...gates]
      .filter(
        ([marker]) =>
          marker !== "CASE_DELEGATE_EXEC" && prompt.includes(marker),
      )
      .toSorted(
        (a, b) => prompt.lastIndexOf(b[0]) - prompt.lastIndexOf(a[0]),
      )[0];
    if (active && !item) {
      active[1].entered.resolve();
      await active[1].release.promise;
    }
    item ??= {
      id: "message-" + sequence,
      type: "message",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text:
            body.text?.format?.type === "json_schema"
              ? '{"title":"Exchange fixture"}'
              : "NATIVE_FIXTURE_DONE",
        },
      ],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item },
        {
          type: "response.completed",
          response: {
            id,
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]
        .map(
          (event) =>
            "event: " +
            event.type +
            "\ndata: " +
            JSON.stringify(event) +
            "\n\n",
        )
        .join(""),
    );
  }
  const providers = createServer((request, response) => {
    respondProvider(request, response).catch((error) => {
      proofs.providerError = error.stack;
      response.writeHead(500, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { message: error.message, type: "fixture_error" },
        }),
      );
    });
  });
  providers.listen(0, "127.0.0.1");
  await once(providers, "listening");
  assert.equal(
    (
      await fetch(
        "http://127.0.0.1:" + providers.address().port + "/probe-network?host",
      )
    ).status,
    200,
  );
  proofs.networkHostReachable = true;
  const claude = await messagesServer(async (body) => {
    const prompt = JSON.stringify(body.messages);
    if (prompt.includes("CASE_CLAUDE_SOURCE") && body.tools?.length) {
      const returned = body.messages
        .flatMap(({ content }) => (Array.isArray(content) ? content : []))
        .some(({ tool_use_id }) => tool_use_id === "claude-source-ask");
      if (!returned && !prompt.includes("Claudex 委派执行结果")) {
        const tool = body.tools.find(({ name }) =>
          name.endsWith("__ask_codex"),
        );
        assert(tool, "Claude source publishes ask_codex");
        return [
          {
            type: "tool_use",
            id: "claude-source-ask",
            name: tool.name,
            input: {
              request: "CASE_CODEX_EXEC return isolated answer",
              request_id: "claude-source",
              scope: "research",
            },
          },
        ];
      }
      proofs.claudeSourceReturned = prompt.includes("Claudex 委派执行结果");
    }
    if (prompt.includes("CASE_RELAY_INPUT") && body.tools?.length) {
      const returned = body.messages
        .flatMap(({ content }) => (Array.isArray(content) ? content : []))
        .some(({ tool_use_id }) => tool_use_id === "relay-question");
      if (!returned)
        return [
          {
            type: "tool_use",
            id: "relay-question",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  question: "Choose the isolated fixture color",
                  header: "Color",
                  options: [
                    { label: "Blue", description: "Fixture blue" },
                    { label: "Green", description: "Fixture green" },
                  ],
                  multiSelect: false,
                },
              ],
            },
          },
        ];
      proofs.relayAnswer = prompt;
    }
    if (prompt.includes("CASE_CLAUDE_RESEARCH")) {
      const blocks = body.messages.flatMap(({ content }) =>
        Array.isArray(content) ? content : [],
      );
      if (!blocks.some(({ tool_use_id }) => tool_use_id === "toolu_write")) {
        proofs.claudeTools = body.tools.map(({ name }) => name);
        return [
          {
            type: "tool_use",
            id: "toolu_write",
            name: "Write",
            input: {
              file_path: join(cwd, "claude-write-canary"),
              content: "must be blocked",
            },
          },
          {
            type: "tool_use",
            id: "toolu_network",
            name: "Bash",
            input: {
              command:
                "curl --noproxy '*' --connect-timeout 2 -sS 'http://127.0.0.1:" +
                providers.address().port +
                "/probe-network?sandbox'",
            },
          },
        ];
      }
      proofs.claudeToolResults = blocks.filter(({ tool_use_id }) =>
        ["toolu_write", "toolu_network"].includes(tool_use_id),
      );
    }
    if (prompt.includes("CASE_DELEGATE_EXEC")) {
      const held = gates.get("CASE_DELEGATE_EXEC");
      held?.entered.resolve();
      if (held) await held.release.promise;
    }
    return [{ type: "text", text: "CLAUDE_DONE_MARKER" }];
  });
  process.env.ANTHROPIC_BASE_URL = claude.url;
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const nativeUrl = "ws://127.0.0.1:" + reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const fixtureMcp = fileURLToPath(
    new URL("./codex-elicitation-mcp.mjs", import.meta.url),
  );
  await writeFile(
    join(home, "config.toml"),
    [
      'model="gpt-5.4"',
      'model_provider="fixture"',
      'approval_policy="never"',
      "[model_providers.fixture]",
      'name="fixture"',
      'base_url="http://127.0.0.1:' + providers.address().port + '/v1"',
      'wire_api="responses"',
      "[mcp_servers.approval_audit]",
      "command=" + JSON.stringify(process.execPath),
      "args=" + JSON.stringify([fixtureMcp]),
    ].join("\n"),
  );
  const native = spawn("codex", ["app-server", "--listen", nativeUrl], {
    env: { ...process.env, CODEX_HOME: home },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  native.stderr.on("data", (chunk) => (stderr += chunk));
  await until(() => stderr.includes("listening on:"), "native CLI listening");
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(proxy, "listening");
  const controls = { dropMarker: null, ack: null, read: null };
  proxy.on("connection", (client) => {
    const upstream = new WebSocket(nativeUrl),
      queued = [],
      pending = new Map();
    client.on("message", (bytes) => {
      const packet = JSON.parse(bytes);
      nativeRequests.push(packet);
      if (packet.method === "turn/start" && packet.params.toolOutput)
        pending.set(String(packet.id), packet);
      if (
        controls.read &&
        packet.method === "thread/read" &&
        packet.params.threadId === controls.read.threadId &&
        facts("exchange").some(({ body }) => body === controls.read.marker)
      ) {
        controls.read.entered.value = true;
        controls.read.entered.resolve();
        const held = controls.read;
        held.release.promise.then(() => {
          if (upstream.readyState === WebSocket.OPEN)
            upstream.send(JSON.stringify(packet));
        });
        return;
      }
      const text = JSON.stringify(packet);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
      else queued.push(text);
    });
    upstream.on("open", () => queued.forEach((text) => upstream.send(text)));
    upstream.on("message", async (bytes) => {
      const packet = JSON.parse(bytes),
        request = pending.get(String(packet.id));
      if (request) {
        pending.delete(String(packet.id));
        const text = request.params.toolOutput.output;
        if (controls.dropMarker && text.includes(controls.dropMarker)) return;
        if (controls.ack && text.includes(controls.ack.marker)) {
          const held = controls.ack;
          held.entered.value = true;
          held.entered.resolve();
          await held.release.promise;
        }
      }
      if (client.readyState === WebSocket.OPEN) client.send(bytes.toString());
    });
    upstream.on("error", () => client.close());
    upstream.on("close", () => client.close());
    client.on("close", () => upstream.terminate());
  });
  const config = readConfig({
    ...process.env,
    CLAUDEX_WEB_CONFIG_DIR: root,
    CLAUDEX_WEB_BACKENDS_FILE: join(root, "backends.json"),
    CODEX_HOME: home,
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    DEFAULT_CWD: cwd,
    CODEX_APP_SERVER_URL: "ws://127.0.0.1:" + proxy.address().port,
  });
  const configuration = createBackendConfiguration(config);
  await configuration.save({ id: "claude", type: "claude", enabled: true });
  let service,
    web,
    nextId = 0;
  const replies = new Map(),
    client = { readyState: 1 };
  async function connect() {
    service = createExchangeServiceClient({
      config,
      version: { displayVersion: "exchange-native-fixture" },
      send: (_client, message) => replies.get(message.id)?.(message),
      broadcast: (message) => events.push(message),
    });
    await service.connect();
    await until(
      () =>
        service
          .state()
          .params.backends.filter(({ id }) => id !== "agy")
          .every(({ ready }) => ready),
      "real native adapters ready",
    );
  }
  async function rpc(method, params = {}) {
    let timer;
    const id = "fixture-" + ++nextId,
      reply = Promise.withResolvers();
    replies.set(id, reply.resolve);
    try {
      await service.receive(client, { id, method, params });
      const message = await Promise.race([
        reply.promise,
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("RPC timeout: " + method)),
            40000,
          );
        }),
      ]);
      if (message.error) throw new Error(message.error.message);
      return message.result;
    } finally {
      clearTimeout(timer);
      replies.delete(id);
    }
  }
  async function endpoint() {
    const { backends } = await configuration.read();
    const backend = backends.find(({ id }) => id === "codex");
    const runtimeId = runtimeIdentity(backend);
    return {
      runtimeId,
      socketPath: join(
        tmpdir(),
        "claudex-chat-" + process.getuid(),
        createHash("sha256").update(root).digest("hex").slice(0, 24) + ".sock",
      ),
      token: createHmac(
        "sha256",
        await readFile(
          join(root, "conversation-manager", "exchange-gateway-key"),
        ),
      )
        .update(runtimeId)
        .digest("base64url"),
    };
  }
  async function chat(from, to, body, key = randomUUID()) {
    return callConversationGateway(await endpoint(), {
      threadId: from,
      name: "thread_chat",
      args: {
        action: "send",
        threadId: to.startsWith("backend:") ? to : "backend:codex:" + to,
        body,
        requestId: key,
      },
    });
  }
  const ledgerPath = join(root, "conversation-manager", "exchange.sqlite");
  function facts(kind) {
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      return db
        .prepare("SELECT record FROM entities WHERE kind=? ORDER BY rowid")
        .all(kind)
        .map(({ record }) => JSON.parse(record));
    } finally {
      db.close();
    }
  }
  async function delivery(id, phase) {
    return until(
      () => {
        const row = facts("delivery").find(
          ({ exchangeId }) => exchangeId === id,
        );
        return row?.phase === phase && row;
      },
      "delivery " + id + " -> " + phase,
    );
  }
  async function startWeb() {
    web = spawn(
      process.execPath,
      [fileURLToPath(new URL("../../server/src/server.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PORT: "0",
          CLAUDEX_WEB_CONFIG_DIR: root,
          CLAUDEX_WEB_BACKENDS_FILE: config.backendsFile,
          CODEX_HOME: home,
          CLAUDE_CONFIG_DIR: config.claudeHome,
          CODEX_APP_SERVER_URL: config.upstreamUrl,
          DEFAULT_CWD: cwd,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let address = "",
      errors = "";
    web.stdout.on("data", (bytes) => {
      address =
        bytes.toString().match(/https:\/\/127\.0\.0\.1:\d+/)?.[0] ?? address;
    });
    web.stderr.on("data", (bytes) => (errors += bytes));
    await until(() => {
      if (web.exitCode !== null) throw new Error(errors);
      return address;
    }, "Web listening");
    return { pid: web.pid, url: address };
  }
  async function stopWeb() {
    if (web && web.exitCode === null) {
      const ended = once(web, "exit");
      web.kill();
      await ended;
    }
  }
  await connect();
  await rpc("lan/providers/save", {
    id: "fixture",
    backendId: "claude",
    name: "Fixture",
    baseUrl: claude.url,
    apiKey: "fixture",
    models: ["fixture-model"],
    protocol: "messages",
  });
  await rpc("lan/backends/save", {
    id: "agy",
    type: "agy",
    delegates: {
      codex: { enabled: true, model: "gpt-5.4", effort: "low" },
      claude: {
        enabled: true,
        model: "fixture-model",
        effort: "medium",
        providerId: "fixture",
      },
    },
    delegationPrompts: [
      {
        id: "codex",
        name: "Codex",
        content: "Coordinate isolated fixture work.",
      },
      {
        id: "claude",
        name: "Claude",
        content: "Coordinate isolated fixture work.",
      },
    ],
    delegationSourcePrompts: { codex: "codex", claude: "claude" },
  });
  return {
    root,
    cwd,
    config,
    proofs,
    events,
    nativeRequests,
    controls,
    bin,
    gate,
    rpc,
    chat,
    delivery,
    facts,
    connect,
    endpoint,
    startWeb,
    stopWeb,
    get service() {
      return service;
    },
    get networkRequests() {
      return networkRequests;
    },
    get nativeVersion() {
      return execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
    },
    async respond(question, result) {
      await service.receive(client, { id: question.id, result });
    },
    async closeClient() {
      await service.close();
    },
    async close() {
      for (const held of gates.values()) held.release.resolve();
      controls.ack?.release.resolve();
      controls.read?.release.resolve();
      await stopWeb();
      await service.close();
      await stopExchangeFixture(root);
      await shutdownBrowserClaudeWorker(config);
      for (const socket of proxy.clients) socket.terminate();
      await new Promise((resolve) => proxy.close(resolve));
      if (native.exitCode === null) {
        const ended = once(native, "exit");
        native.kill();
        await ended;
      }
      providers.closeAllConnections();
      await Promise.all([
        new Promise((resolve) => providers.close(resolve)),
        claude.close(),
      ]);
      process.env = savedEnvironment;
    },
  };
}
