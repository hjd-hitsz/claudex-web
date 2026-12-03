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
const pastedPrompt =
  "解释 `代码` 🔍&#32;\n\n```python claudex-paste before\npass\n```";
const encodedTitle = "恢复&#x20;`会话` &amp; &#x1f50d;";
const plainTitle = "恢复 `会话` & 🔍";
const activePrompt = "请详细讲解流式输出如何和会话标题独立保存";
const activeManual =
  "手动标题 🧪 `索引` &#32; &amp; " + "重连后依然完整".repeat(12);
const activePromptReceived = Promise.withResolvers();
const activeReply = Promise.withResolvers();
const activeTitleRequested = Promise.withResolvers();
const activeTitleReply = Promise.withResolvers();
const titleReply = Promise.withResolvers();
let titleRequests = 0;
const service = await messagesServer(async (body) => {
  const titleInput = body.messages
    .flatMap(({ content }) => content)
    .find((block) => block?.text?.startsWith("<session>"));
  if (!titleInput) {
    if (
      body.messages.some(({ content }) =>
        Array.isArray(content)
          ? content.some(({ text }) => text?.includes(activePrompt))
          : content.includes(activePrompt),
      )
    ) {
      activePromptReceived.resolve();
      await activeReply.promise;
    }
    return [{ type: "text", text: "同步验证完成" }];
  }
  titleRequests++;
  assert.equal(body.output_config?.format?.type, "json_schema");
  if (titleInput.text.includes(noTitlePrompt))
    return [{ type: "text", text: "{}" }];
  if (titleInput.text.includes(activePrompt)) {
    activeTitleRequested.resolve();
    await activeTitleReply.promise;
  }
  if (titleInput.text.includes("解释 `代码`"))
    return [{ type: "text", text: JSON.stringify({ title: encodedTitle }) }];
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
async function expectNativeName(id, name) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { customTitle } = await native("getSessionInfo", id, { dir: cwd });
    if (customTitle === name) return;
    if (Date.now() >= deadline) assert.equal(customTitle, name);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
try {
  await adapter.connect();
  assert.equal(adapter.ready, true);
  const autoId = await start();
  await send(autoId, prompt);
  const waiting = await read(autoId);
  assert.equal(waiting.name, undefined);
  assert.equal(waiting.preview, "Claude Code 对话");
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
  const requestsBefore = titleRequests;
  await send(emptyId, noTitlePrompt);
  const latestInput = noTitlePrompt + "，请再确认一次。";
  await send(emptyId, latestInput);
  list = (await call("thread/list", {})).data;
  assert.equal(list.find(({ id }) => id === emptyId).name, undefined);
  assert.equal((await read(emptyId)).preview, "Claude Code 对话");
  const untitled = await native("getSessionInfo", emptyId, { dir: cwd });
  assert.equal(untitled.customTitle, undefined);
  assert(untitled.summary.startsWith(noTitlePrompt));
  assert(titleRequests > requestsBefore);
  assert(
    !notifications.some(
      (event) =>
        event.method === "thread/name/updated" &&
        event.params.threadId === emptyId,
    ),
  );
  console.log(
    "通过：SDK summary 为用户输入时仍显示通用名称，原生标题请求由 CLI 发起",
  );

  const pastedId = await start();
  const pastedTitle = eventFor("thread/name/updated", pastedId);
  await send(pastedId, pastedPrompt);
  assert.equal((await pastedTitle).threadName, plainTitle);
  assert.equal((await read(pastedId)).name, plainTitle);
  assert.equal(
    (await call("thread/list", { searchTerm: plainTitle })).data[0].id,
    pastedId,
  );
  console.log("通过：原生标题实体只解码一次，详情、通知与搜索匹配同一纯文本");

  const legacyId = await start();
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
      [emptyId]: {
        ...data.sessions[emptyId],
        name: untitled.summary,
        nameSource: "native",
      },
      [legacyId]: {
        ...data.sessions[legacyId],
        name: pastedPrompt,
        nameFormat: undefined,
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
  assert.equal((await read(emptyId)).name, undefined);
  const legacy = await read(legacyId);
  assert.equal(legacy.name, undefined);
  assert.equal(legacy.preview, "新对话");
  assert.equal((await storage.read()).sessions[legacyId].name, pastedPrompt);
  console.log("通过：重启保留正式标题，旧索引的首条输入只留在存储");

  const activeId = await start();
  const running = send(activeId, activePrompt);
  await activePromptReceived.promise;
  const timeout = AbortSignal.timeout(12000);
  await Promise.race([
    activeTitleRequested.promise,
    new Promise((_, reject) =>
      timeout.addEventListener("abort", () => reject(timeout.reason), {
        once: true,
      }),
    ),
  ]);
  assert.equal((await read(activeId)).status.type, "active");
  await call("thread/name/set", { threadId: activeId, name: activeManual });
  assert.equal((await read(activeId)).name, activeManual);
  assert.equal((await storage.read()).sessions[activeId].nameSource, "manual");
  activeReply.resolve();
  await running;
  activeTitleReply.resolve();
  await expectNativeName(activeId, activeManual);
  await native("renameSession", activeId, "稍后写入的原生标题", { dir: cwd });
  await expectNativeName(activeId, activeManual);
  await call("thread/archive", { threadId: activeId });
  const archived = await call("thread/list", {
    archived: true,
    searchTerm: "&#32; &amp;",
  });
  assert.equal(
    archived.data.find(({ id }) => id === activeId)?.name,
    activeManual,
  );
  console.log(
    "通过：运行中重命名立即保存，迟到的原生写入后同步，归档搜索保留字面标题",
  );

  const oldFork = await native("forkSession", pastedId, {
    dir: cwd,
    title:
      (await native("getSessionInfo", pastedId, { dir: cwd })).firstPrompt +
      " (fork)",
  });
  await storage.update((data) => ({
    ...data,
    sessions: {
      ...data.sessions,
      [pastedId]: {
        ...data.sessions[pastedId],
        nativeSessionId: oldFork.sessionId,
        nativeAliases: [pastedId, oldFork.sessionId],
        name: pastedPrompt + " (fork)",
        nameSource: "native",
      },
    },
  }));
  assert.equal((await read(pastedId)).name, plainTitle);
  const { thread: fork } = await call("thread/fork", { threadId: pastedId });
  assert.equal(fork.name, plainTitle);
  assert.equal(
    (await native("getSessionInfo", fork.id, { dir: cwd })).customTitle,
    fork.name,
  );
  assert.equal((await storage.read()).sessions[fork.id].nameSource, "native");
  console.log(
    "通过：历史 SDK 分支的占位改取原会话的原生标题，新分支只传入解析后的标题",
  );
  console.log(adapter.state().params.runtimeVersion);
} finally {
  activeReply.resolve();
  activeTitleReply.resolve();
  titleReply.resolve();
  adapter.close();
  await service.close();
  await rm(root, { recursive: true, force: true });
}
