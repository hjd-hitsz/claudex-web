import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAcpSessions } from "../src/backends/agy/acp-session.mjs";
import { createAgyStore } from "../src/backends/agy/session-store.mjs";

async function fixture(t, withActivity = true, afterResponse = false) {
  const root = await mkdtemp(join(tmpdir(), "agy-acp-notifications-"));
  const store = createAgyStore(root);
  const session = {
    id: "web",
    nativeId: "native",
    cwd: root,
    turns: [],
    nativeExecution: { status: "ready", cursor: -1 },
  };
  await store.change((data) => {
    data.sessions.web = session;
  });
  const events = [];
  let publish;
  const sessions = createAcpSessions({
    store,
    getBackend: () => ({ stateDir: root }),
    emit: (event) => events.push(event),
    execution: {},
    createClient({ onUpdate }) {
      publish = (update) =>
        onUpdate("session/update", { sessionId: "native", update });
      return {
        async call(method) {
          if (method === "initialize")
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: {} } },
            };
          if (method === "session/resume") {
            const initial = () =>
              publish({ sessionUpdate: "usage_update", used: 120, size: 1000 });
            if (afterResponse) setImmediate(initial);
            else initial();
            return { sessionId: "native" };
          }
        },
        close() {},
      };
    },
  });
  t.after(async () => {
    sessions.close();
    await rm(root, { recursive: true, force: true });
  });
  const activity = {
    turn: { id: "turn", items: [] },
    compaction: { update: () => false },
    controller: new AbortController(),
  };
  if (withActivity) sessions.active.set("web", activity);
  const entry = await sessions.open(session);
  const read = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return (await store.read()).sessions.web;
  };
  return { sessions, activity, entry, events, publish, read };
}

test("会话准备期初始用量通知保持 ready，后续请求外用量通知仍建立同步租约", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.read()).nativeExecution.status, "ready");
  assert.equal(f.sessions.native.busy("web"), false);
  assert.equal(
    f.events.some(({ method }) => method === "thread/nativeExecution/updated"),
    false,
  );
  f.sessions.active.delete("web");
  f.publish({ sessionUpdate: "usage_update", used: 180, size: 1000 });
  const saved = await f.read();
  assert.equal(saved.nativeExecution.status, "syncing");
  assert.equal(saved.nativeExecution.pendingUpdates[0].used, 180);
  assert.equal(f.sessions.native.busy("web"), true);
});

test("初始用量过滤保留准备期工具、执行中正文与后台完成通知", async (t) => {
  const f = await fixture(t);
  f.publish({
    sessionUpdate: "tool_call",
    toolCallId: "background",
    title: "run_command",
  });
  assert.equal(
    (await f.read()).nativeExecution.pendingUpdates[0].toolCallId,
    "background",
  );
  f.activity.entry = f.entry;
  f.activity.submitted = true;
  f.publish({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "当前执行正文" },
  });
  assert.equal(f.activity.turn.items[0].text, "当前执行正文");
  f.sessions.active.delete("web");
  f.publish({
    sessionUpdate: "tool_call_update",
    toolCallId: "background",
    status: "completed",
  });
  f.publish({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "后台完成通知" },
  });
  const saved = await f.read();
  assert.deepEqual(
    saved.nativeExecution.pendingUpdates.map(
      ({ sessionUpdate }) => sessionUpdate,
    ),
    ["tool_call", "tool_call_update", "agent_message_chunk"],
  );
  assert.equal(f.sessions.native.busy("web"), true);
});

test("独立 thread/resume 的初始 usage 保持 ready，无 activity 时后续 usage 仍进入同步", async (t) => {
  const f = await fixture(t, false);
  assert.equal((await f.read()).nativeExecution.status, "ready");
  assert.equal(f.sessions.native.busy("web"), false);
  f.publish({ sessionUpdate: "usage_update", used: 180, size: 1000 });
  assert.equal((await f.read()).nativeExecution.status, "syncing");
});

test("resume 响应之后抵达的首条初始 usage 保持 ready，后续请求外用量仍同步", async (t) => {
  const f = await fixture(t, false, true);
  assert.equal((await f.read()).nativeExecution.status, "ready");
  assert.equal(f.sessions.native.busy("web"), false);
  f.publish({ sessionUpdate: "usage_update", used: 180, size: 1000 });
  assert.equal((await f.read()).nativeExecution.status, "syncing");
});
