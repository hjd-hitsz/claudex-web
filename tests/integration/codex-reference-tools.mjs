import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { referenceToolParams } from "../../server/src/backends/codex/reference-tools.mjs";
import { codexConversationToolParams } from "../../server/src/backends/codex/conversation-tools.mjs";
import { createConversationManager } from "../../server/src/conversation-manager/manager.mjs";

const root = await mkdtemp(join(tmpdir(), "claudex-reference-native-"));
const home = join(root, "home");
await mkdir(home);
await writeFile(join(home, "config.toml"), 'model = "gpt-5.4"\n');
const manager = createConversationManager({ configDir: root });
await manager.start();
const reads = [];
const sourceId = "fixture-history";
const fixtureThread = (threadId) => ({
  threadId,
  title: "隔离引用",
  cwd: root,
});
const source = {
  readThread: async (id) => (id === sourceId ? fixtureThread(id) : null),
  readHistory: async (params) => {
    reads.push(params);
    return {
      data: [
        {
          id: "saved-turn",
          items: [{ type: "agentMessage", text: "测试回答" }],
        },
      ],
      nextCursor: null,
    };
  },
};
manager.bindBackend(
  { id: "claude", type: "claude", dataDir: root },
  () => source,
);
const caller = { readThread: async (id) => fixtureThread(id) };
const { conversationToolEndpoint: endpoint } = manager.bindBackend(
  { id: "codex", type: "codex", dataDir: home },
  () => caller,
);
const cli = process.env.CODEX_EXECUTABLE || "codex";
const child = spawn(cli, ["app-server", "--listen", "stdio://"], {
  env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: home },
  stdio: ["pipe", "pipe", "inherit"],
});
const exit = once(child, "exit");
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let seq = 0;
lines.on("line", (line) => {
  const packet = JSON.parse(line);
  const request = pending.get(packet.id);
  if (!request) return;
  pending.delete(packet.id);
  if (packet.error) request.reject(new Error(packet.error.message));
  else request.resolve(packet.result);
});
function call(method, params) {
  const id = ++seq;
  const request = Promise.withResolvers();
  const timeout = setTimeout(
    () => request.reject(new Error(method + " 超时")),
    20000,
  );
  pending.set(id, request);
  child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  return request.promise.finally(() => {
    clearTimeout(timeout);
    pending.delete(id);
  });
}
try {
  await call("initialize", {
    clientInfo: { name: "reference_validation", version: "1" },
    capabilities: { experimentalApi: true },
  });
  child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  const { thread } = await call(
    "thread/start",
    codexConversationToolParams(
      "thread/start",
      referenceToolParams(
        "thread/start",
        {
          cwd: root,
          ephemeral: false,
          approvalPolicy: "never",
          sandbox: "read-only",
        },
        endpoint,
      ),
      endpoint,
    ),
  );
  const status = await call("mcpServerStatus/list", { threadId: thread.id });
  const registered = status.data.filter(({ tools }) => tools?.read_thread);
  assert.deepEqual(
    registered.map(({ name }) => name),
    ["claudex_references"],
  );
  const result = await call("mcpServer/tool/call", {
    threadId: thread.id,
    server: "claudex_references",
    tool: "read_thread",
    arguments: { threadId: "backend:claude:" + sourceId },
  });
  assert.equal(Boolean(result.isError), false, JSON.stringify(result));
  const history = JSON.parse(result.content[0].text);
  assert.match(history.threadId, /^conversation:/);
  assert.match(JSON.stringify(history.turns), /测试回答/);
  assert.deepEqual(reads, [
    { threadId: sourceId, limit: 10, sortDirection: "desc", itemsView: "full" },
  ]);
  console.log(execFileSync(cli, ["--version"], { encoding: "utf8" }).trim());
  console.log(
    "PASS 真实 Codex 唯一发布 claudex_references.read_thread，经认证网关按旧 backend: 地址读取跨端历史。",
  );
} finally {
  lines.close();
  child.stdin.end();
  child.kill("SIGTERM");
  await exit;
  await manager.close();
  await rm(root, { recursive: true, force: true });
}
