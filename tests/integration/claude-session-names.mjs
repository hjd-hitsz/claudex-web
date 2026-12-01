import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeAdapter } from "../../server/src/backends/claude/adapter.mjs";
import { createSessionReader } from "../../server/src/backends/claude/history.mjs";
import { createClaudeSessionIndex } from "../../server/src/backends/claude/session-index.mjs";
import { messagesServer } from "../helpers/claude-messages-server.mjs";

const root = await mkdtemp(join(tmpdir(), "claude-session-names-"));
const cwd = join(root, "workspace");
await mkdir(cwd);
const backend = {
  id: "claude",
  type: "claude",
  executable: process.env.CLAUDE_EXECUTABLE || "claude",
  dataDir: join(root, "native"),
  stateDir: join(root, "web"),
};
const prompt = "请解释同步应用如何在连接中断以后恢复尚未确认的任务";
const title = "恢复同步任务";
const manual = "自定义同步排障";
const noTitlePrompt = "请解释断线验证中怎样识别没有生成的标题";
const titleReply = Promise.withResolvers();
let titleRequests = 0;
const service = await messagesServer(async (body) => {
  const titleInput = body.messages
    .flatMap(({ content }) => content)
    .find((block) => block?.text?.startsWith("<session>"));
  if (!titleInput) return [{ type: "text", text: "同步验证完成" }];
  titleRequests++;
  if (titleInput.text.includes(noTitlePrompt))
    return [{ type: "text", text: "{}" }];
  await titleReply.promise;
  return [{ type: "text", text: JSON.stringify({ title }) }];
});
const provider = {
  id: "fixture",
  baseUrl: service.url,
  apiKey: "synthetic-test-token",
  models: ["fixture-model"],
};
const events = new EventEmitter();
const notifications = [];
let sequence = 0;
function createAdapter() {
  return createClaudeAdapter({
    backend,
    config: { defaultCwd: cwd },
    providers: { get: async () => provider, list: async () => [provider] },
    broadcast(event) {
      notifications.push(event);
      events.emit(event.method, event.params);
    },
    send: (client, response) => client.deliver(response),
  });
}
let adapter = createAdapter();
function call(method, params) {
  return new Promise((resolve, reject) =>
    adapter.receive(
      {
        deliver(response) {
          if (response.error) reject(new Error(response.error.message));
          else resolve(response.result);
        },
      },
      { id: ++sequence, method, params },
    ),
  );
}
function eventFor(method, id) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      events.off(method, listener);
      reject(new Error(`等待 ${method} 超时`));
    }, 15000);
    deadline.unref();
    function listener(params) {
      if (params.threadId !== id) return;
      clearTimeout(deadline);
      events.off(method, listener);
      resolve(params);
    }
    events.on(method, listener);
  });
}
async function start() {
  const { thread } = await call("thread/start", {
    cwd,
    providerId: provider.id,
    model: provider.models[0],
  });
  return thread.id;
}
async function send(id, text) {
  const completed = eventFor("turn/completed", id);
  await call("turn/start", {
    threadId: id,
    input: [{ type: "text", text }],
  });
  assert.equal((await completed).turn.status, "completed");
}
const read = async (id) => (await call("thread/read", { threadId: id })).thread;
const native = createSessionReader(backend);
try {
  await adapter.connect();
  assert.equal(adapter.ready, true);
  const autoId = await start();
  await send(autoId, prompt);
  assert.equal((await read(autoId)).name, prompt);
  assert.equal(
    (await native("getSessionInfo", autoId, { dir: cwd })).customTitle,
    undefined,
  );

  const updated = eventFor("thread/name/updated", autoId);
  titleReply.resolve();
  assert.equal((await updated).threadName, title);
  assert.equal((await read(autoId)).name, title);
  assert.equal(
    (await native("getSessionInfo", autoId, { dir: cwd })).customTitle,
    title,
  );
  assert.equal(titleRequests, 1);
  console.log("通过：首轮结束后才落盘的原生标题实时同步，原生标题请求 1 次");

  const manualId = await start();
  await call("thread/name/set", { threadId: manualId, name: manual });
  await send(manualId, prompt);
  let list = (await call("thread/list", {})).data;
  assert.equal(list.find(({ id }) => id === manualId).name, manual);
  assert.equal(
    (await native("getSessionInfo", manualId, { dir: cwd })).customTitle,
    manual,
  );
  await call("thread/name/set", { threadId: autoId, name: manual });
  assert.equal(
    (await native("getSessionInfo", autoId, { dir: cwd })).customTitle,
    manual,
  );
  console.log("通过：首轮前手动命名保留，首轮后手动改名写回原生记录");

  const emptyId = await start();
  await send(emptyId, noTitlePrompt);
  list = (await call("thread/list", {})).data;
  assert.equal(list.find(({ id }) => id === emptyId).name, noTitlePrompt);
  assert.equal(
    notifications.filter(
      ({ method, params }) =>
        method === "thread/name/updated" && params.threadId === emptyId,
    ).length,
    0,
  );
  console.log("通过：无效标题仍显示首条输入，未发送改名事件");

  adapter.close();
  const storage = createClaudeSessionIndex(backend.stateDir);
  await storage.update((data) => ({
    ...data,
    sessions: {
      ...data.sessions,
      [manualId]: { ...data.sessions[manualId], nameSource: undefined },
      [autoId]: {
        ...data.sessions[autoId],
        name: prompt,
        nameSource: "prompt",
      },
    },
  }));
  adapter = createAdapter();
  await adapter.connect();
  list = (await call("thread/list", {})).data;
  assert.equal(list.find(({ id }) => id === autoId).name, manual);
  assert.equal(list.find(({ id }) => id === manualId).name, manual);
  assert.equal((await storage.read()).sessions[autoId].nameSource, "native");
  console.log("通过：重启后列表补齐原生标题，保留老索引中已有的自定义名称");
  console.log(adapter.state().params.runtimeVersion);
} finally {
  titleReply.resolve();
  adapter.close();
  await service.close();
  await rm(root, { recursive: true, force: true });
}
