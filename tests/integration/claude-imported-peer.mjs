import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const externalPrompt = "外部 CLI 历史夹具初始正文";
const manualPrompt = "在 Claudex 中显式续聊";
const peerBody = "显式续聊后收到的跨端消息";

export async function verifyImportedClaudePeer({
  backend,
  root,
  cwd,
  fixture,
  codexId,
  manager,
  call,
  tool,
  readCodex,
  codexStatus,
  until,
  events,
}) {
  await mkdir(backend.dataDir, { recursive: true, mode: 0o700 });
  const nativeId = randomUUID();
  const { stdout } = await exec(
    backend.executable,
    [
      "--bare",
      "--print",
      "--output-format",
      "json",
      "--model",
      "fixture-model",
      "--session-id",
      nativeId,
      externalPrompt,
    ],
    {
      cwd,
      timeout: 20000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        CLAUDE_CONFIG_DIR: backend.dataDir,
        ANTHROPIC_BASE_URL: fixture.url,
        ANTHROPIC_API_KEY: "isolated",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  );
  const nativeResult = JSON.parse(stdout);
  assert.equal(nativeResult.session_id, nativeId);
  assert.equal(nativeResult.is_error, false);
  const alias = "backend:claude:" + nativeId;
  await assert.rejects(manager.resolve(alias), /目标会话不可读取/);
  const listing = await call("thread/list", { limit: 50 });
  assert.equal(
    listing.data.find(({ id }) => id === nativeId)?.canAcceptDirectInput,
    false,
  );
  const external = await manager.resolve(alias);
  assert.equal(external.readable, true);
  assert.equal(external.canAcceptDirectInput, false);
  const read = await readCodex(codexId, { threadId: alias });
  assert.match(JSON.stringify(read.turns), new RegExp(externalPrompt));
  const liveList = await tool(codexId, "list_active_threads", {
    scope: "global",
  });
  assert(
    !liveList.threads.some(({ threadId }) => threadId === external.threadId),
  );
  const send = (requestId) =>
    tool(codexId, "thread_chat", {
      action: "send",
      threadId: external.threadId,
      requestId,
      body: peerBody,
    });
  const denied = await send("imported-before-resume");
  assert.equal(denied.status, "failed");
  assert.match(
    (await codexStatus(codexId, denied.messageId)).receipt.reason,
    /请先在 Claudex 中显式续聊一轮/,
  );
  const { turn } = await call("turn/start", {
    threadId: nativeId,
    providerId: "fixture",
    model: "fixture-model",
    input: [{ type: "text", text: manualPrompt }],
  });
  const continued = await until(
    () =>
      events.find(
        ({ method, params }) =>
          method === "turn/completed" && params.turn.id === turn.id,
      )?.params.turn,
    "显式续接外部 CLI 会话",
  );
  assert.equal(continued.status, "completed");
  const owned = await manager.resolve(alias);
  assert.equal(owned.threadId, external.threadId);
  assert.equal(owned.canAcceptDirectInput, true);
  const sent = await send("imported-after-resume");
  await until(
    async () =>
      (await codexStatus(codexId, sent.messageId)).status === "delivered",
    "已接管会话收到来信",
  );
  const confirmed = await until(async () => {
    const page = await readCodex(codexId, { threadId: alias });
    return (
      page.turns.some(({ items }) =>
        items.some(
          ({ type, body }) => type === "peerMessage" && body === peerBody,
        ),
      ) && page
    );
  }, "原生 CLI 会话历史保留来信");
  const beforeAndAfter = JSON.stringify(confirmed.turns);
  assert.match(beforeAndAfter, new RegExp(externalPrompt));
  assert.match(beforeAndAfter, new RegExp(manualPrompt));
  console.log(
    "PASS 外部原生 Claude CLI 会话导入后可 list/read，缺席活跃目录且自动投递 failed；显式续聊后原地址可自动唤醒，原生历史保留旧正文和来信。",
  );
}
