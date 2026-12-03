import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendConfiguration } from "../../server/src/backends/configuration.mjs";
import { createClaudeWorkerAdapter } from "../../server/src/backends/claude/worker-client.mjs";
import {
  exchangeNativeFixture,
  until,
} from "../helpers/exchange-native-fixture.mjs";
import {
  readOnlyThread,
  readOnlyTurn,
} from "../../packages/background-terminal/thread-policy.mjs";

const output =
  process.env.EXCHANGE_PROOF_DIR ||
  ".cache/exchange-stage2-continue/service-matrix";
await mkdir(output, { recursive: true });
const fixture = await exchangeNativeFixture({
  systemd: process.argv.includes("--systemd"),
});
const results = [];
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );
const ledgerPath = join(
  fixture.root,
  "conversation-manager",
  "exchange.sqlite",
);
function attempts(deliveryId) {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT record FROM attempts WHERE delivery=?")
      .all(deliveryId)
      .map(({ record }) => JSON.parse(record));
  } finally {
    db.close();
  }
}
async function record(name, run) {
  const startedAt = Date.now();
  try {
    const evidence = await run();
    results.push({
      name,
      status: "passed",
      durationMs: Date.now() - startedAt,
      evidence,
    });
    console.log(JSON.stringify(results.at(-1)));
  } catch (error) {
    results.push({
      name,
      status: "failed",
      durationMs: Date.now() - startedAt,
      error: error.stack,
    });
    throw error;
  } finally {
    await writeFile(
      join(output, "results.json"),
      JSON.stringify(
        { root: fixture.root, nativeVersion: fixture.nativeVersion, results },
        null,
        2,
      ),
    );
  }
}
async function done(threadId, turnId) {
  return until(
    () =>
      fixture.events.find(
        ({ method, params }) =>
          method === "turn/completed" &&
          params.threadId === threadId &&
          params.turn.id === turnId,
      ),
    "native turn completed",
  );
}
async function newThread(params = {}) {
  return (
    await fixture.rpc("thread/start", {
      backendId: "codex",
      cwd: fixture.cwd,
      model: "gpt-5.4",
      ...params,
    })
  ).thread.id;
}
async function input(threadId, marker, params = {}) {
  return (
    await fixture.rpc("turn/start", {
      threadId,
      input: [{ type: "text", text: marker }],
      ...params,
    })
  ).turn;
}
async function idleThread(marker) {
  const id = await newThread();
  const turn = await input(id, marker);
  await done(id, turn.id);
  return id;
}
async function restart(signal = "SIGKILL") {
  const before = await fixture.service.snapshot();
  await fixture.closeClient();
  process.kill(before.pid, signal);
  await until(() => {
    try {
      process.kill(before.pid, 0);
      return false;
    } catch {
      return true;
    }
  }, "service process exit");
  await fixture.connect();
  const after = await fixture.service.snapshot();
  assert.notEqual(before.pid, after.pid);
  return { before: before.pid, after: after.pid };
}
try {
  await record("independent_service_supervision", async () => {
    const { pid } = await fixture.service.snapshot();
    const cgroup = await readFile(`/proc/${pid}/cgroup`, "utf8");
    if (process.argv.includes("--systemd"))
      assert.match(cgroup, /claudex-exchange-.*\.service/);
    else assert.doesNotMatch(cgroup, /claudex-exchange-.*\.service/);
    return { pid, cgroup, systemd: process.argv.includes("--systemd") };
  });
  await record("codex_research_write_and_network_block", async () => {
    const threadId = await newThread(readOnlyThread);
    const turn = await input(threadId, "CASE_RESEARCH", readOnlyTurn);
    await done(threadId, turn.id);
    assert.equal(await exists(join(fixture.cwd, "codex-write-canary")), false);
    const writeOutput = JSON.parse(fixture.proofs.codexWrite).output;
    const networkOutput = JSON.parse(fixture.proofs.codexNetwork).output;
    assert.match(
      writeOutput,
      /read.only|permission denied|not permitted|只读文件系统/i,
    );
    assert.doesNotMatch(
      fixture.proofs.codexWrite,
      /execvp|No such file or directory|command not found/,
    );
    assert.equal(fixture.networkRequests, 0);
    assert.equal(fixture.proofs.networkHostReachable, true);
    assert.match(networkOutput, /curl:.*(connect|permitted|denied)/i);
    assert.doesNotMatch(
      networkOutput,
      /no matches found|execvp|command not found/,
    );
    return {
      threadId,
      turnId: turn.id,
      writeOutput: fixture.proofs.codexWrite,
      networkOutput: fixture.proofs.codexNetwork,
      networkRequests: fixture.networkRequests,
    };
  });
  await record("native_approval_route", async () => {
    const threadId = await newThread({
      sandbox: "workspace-write",
      approvalPolicy: "untrusted",
    });
    const turn = await input(threadId, "CASE_APPROVAL");
    const question = await until(
      () =>
        fixture.events.find(
          ({ method, params }) =>
            method?.endsWith("/requestApproval") &&
            params.threadId === threadId,
        ),
      "native command approval",
    );
    await fixture.respond(question, { decision: "decline" });
    await done(threadId, turn.id);
    assert.equal(await exists(join(fixture.cwd, "approval-canary")), false);
    return {
      threadId,
      method: question.method,
      requestId: question.id,
      decision: "decline",
    };
  });
  await record("native_question_route", async () => {
    const threadId = await newThread({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    const pending = fixture.rpc("mcpServer/tool/call", {
      threadId,
      server: "approval_audit",
      tool: "confirm",
      arguments: { kind: "form" },
    });
    pending.catch(() => {});
    const question = await until(
      () =>
        fixture.events.find(
          ({ method, params }) =>
            method === "mcpServer/elicitation/request" &&
            params.threadId === threadId,
        ),
      "native MCP form",
    );
    await fixture.respond(question, {
      action: "accept",
      content: { confirm: true },
    });
    const response = await pending;
    assert(JSON.stringify(response).includes("confirm"));
    return {
      threadId,
      requestId: question.id,
      method: question.method,
      response,
    };
  });
  const sender = await idleThread("sender fixture initialization");
  await record("busy_queue", async () => {
    const target = await idleThread("busy target initialization"),
      held = fixture.gate("CASE_BUSY_HOLD");
    const turn = await input(target, "CASE_BUSY_HOLD");
    await until(() => held.entered.value, "native gate entered", 60000);
    const sent = await fixture.chat(sender, target, "CASE_BUSY_DELIVERY");
    const waiting = await fixture.delivery(sent.messageId, "waiting");
    assert.equal(
      fixture.nativeRequests.filter(
        ({ method, params }) =>
          method === "turn/start" &&
          params.toolOutput?.output.includes("CASE_BUSY_DELIVERY"),
      ).length,
      0,
    );
    held.release.resolve();
    await done(target, turn.id);
    const delivered = await fixture.delivery(sent.messageId, "delivered");
    return {
      messageId: sent.messageId,
      waitingPhase: waiting.phase,
      deliveredPhase: delivered.phase,
      attempts: attempts(delivered.id),
    };
  });
  await record("archive_wait_and_restore", async () => {
    const target = await idleThread("archived target initialization");
    await fixture.rpc("thread/archive", { threadId: target });
    const sent = await fixture.chat(sender, target, "CASE_ARCHIVE_DELIVERY");
    await fixture.delivery(sent.messageId, "waiting");
    await fixture.rpc("thread/unarchive", { threadId: target });
    const delivered = await fixture.delivery(sent.messageId, "delivered");
    return {
      messageId: sent.messageId,
      phase: delivered.phase,
      attempts: attempts(delivered.id),
    };
  });
  await record("web_exit_continues_execution_and_result_return", async () => {
    const web = await fixture.startWeb(),
      held = fixture.gate("CASE_DELEGATE_EXEC");
    const source = await newThread({ delegationMode: true });
    const turn = await input(source, "CASE_DELEGATE");
    await until(() => held.entered.value, "native gate entered", 60000);
    await done(source, turn.id);
    const before = await fixture.service.snapshot();
    await fixture.closeClient();
    await fixture.stopWeb();
    const exitedAt = Date.now();
    held.release.resolve();
    await until(
      () => fixture.proofs.returnObservedAt > exitedAt,
      "result after Web exit",
      60000,
    );
    await fixture.connect();
    const after = await fixture.service.snapshot();
    assert.equal(before.pid, after.pid);
    const results = fixture
      .facts("exchange")
      .filter(
        ({ executionWorkId, envelope }) =>
          !executionWorkId && envelope?.nativeTaskId,
      );
    await Promise.all(
      results.map(({ id }) => fixture.delivery(id, "delivered")),
    );
    assert(
      results.some(
        (exchange) =>
          fixture.facts("delivery").find(({ id }) => id === exchange.deliveryId)
            ?.phase === "delivered",
      ),
    );
    return {
      webPid: web.pid,
      managerPid: after.pid,
      webExitedAt: exitedAt,
      nativeReturnObservedAt: fixture.proofs.returnObservedAt,
      resultExchanges: results.map(({ id, deliveryId }) => ({
        id,
        deliveryId,
      })),
    };
  });
  await record("exchange_restart_preserves_running_delegation", async () => {
    const held = fixture.gate("CASE_DELEGATE_EXEC");
    const source = await newThread({ delegationMode: true });
    const turn = await input(source, "CASE_DELEGATE");
    await until(() => held.entered.value, "native execution held", 60000);
    await done(source, turn.id);
    const work = fixture
      .facts("execution_work")
      .find((item) => item.phase === "running");
    assert(work?.nativeExecutor);
    const pids = await restart("SIGTERM");
    held.release.resolve();
    const completed = await until(
      () =>
        fixture
          .facts("execution_work")
          .find((item) => item.id === work.id && item.phase === "completed"),
      "delegation recovered",
      60000,
    );
    assert.deepEqual(completed.nativeExecutor, work.nativeExecutor);
    const original = fixture
      .facts("exchange")
      .find((item) => item.id === work.exchangeId);
    const result = await until(
      () =>
        fixture
          .facts("exchange")
          .find(
            (item) => item.taskId === original.taskId && !item.executionWorkId,
          ),
      "recovered result",
      60000,
    );
    await fixture.delivery(result.id, "delivered");
    return {
      ...pids,
      nativeExecutor: completed.nativeExecutor,
      workId: work.id,
      attempts: attempts(original.deliveryId),
      resultExchange: result.id,
    };
  });
  await record("claude_research_write_and_network_block", async () => {
    const source = await newThread({ delegationMode: true });
    const turn = await input(source, "CASE_CLAUDE_RESEARCH");
    await done(source, turn.id);
    await until(
      () => fixture.proofs.claudeToolResults?.length === 2,
      "Claude native denial results",
      60000,
    );
    assert.equal(await exists(join(fixture.cwd, "claude-write-canary")), false);
    assert.equal(fixture.networkRequests, 0);
    assert.equal(fixture.proofs.claudeTools.includes("Write"), false);
    assert.equal(fixture.proofs.claudeTools.includes("Bash"), false);
    assert(fixture.proofs.claudeToolResults.every(({ is_error }) => is_error));
    for (const result of fixture.proofs.claudeToolResults)
      assert.match(result.content, /disabled for this session/);
    await until(
      () =>
        fixture
          .facts("execution_work")
          .every(({ phase }) => phase === "completed"),
      "research execution settled",
    );
    for (const exchange of fixture
      .facts("exchange")
      .filter(({ executionWorkId }) => !executionWorkId))
      await fixture.delivery(exchange.id, "delivered");
    return {
      results: fixture.proofs.claudeToolResults,
      networkRequests: fixture.networkRequests,
    };
  });
  await record("crash_before_native_submission", async () => {
    const target = await idleThread("before-submit target");
    fixture.controls.read = {
      threadId: target,
      marker: "CASE_BEFORE_SUBMIT",
      entered: Promise.withResolvers(),
      release: Promise.withResolvers(),
    };
    const sent = await fixture.chat(sender, target, "CASE_BEFORE_SUBMIT");
    await until(
      () => fixture.controls.read.entered.value,
      "submission read blocked",
    );
    const before = fixture
      .facts("delivery")
      .find(({ exchangeId }) => exchangeId === sent.messageId);
    assert.equal(before.phase, "pending");
    assert.equal(attempts(before.id).length, 0);
    fixture.controls.read = null;
    const pids = await restart();
    const delivered = await fixture.delivery(sent.messageId, "delivered");
    assert.equal(attempts(delivered.id).length, 1);
    return {
      ...pids,
      messageId: sent.messageId,
      attempts: attempts(delivered.id),
    };
  });
  await record("crash_after_native_response_loss", async () => {
    const target = await idleThread("response-loss target"),
      held = fixture.gate("CASE_RESPONSE_LOSS");
    fixture.controls.dropMarker = "CASE_RESPONSE_LOSS";
    const sent = await fixture.chat(sender, target, "CASE_RESPONSE_LOSS");
    await until(() => held.entered.value, "native gate entered", 60000);
    const before = fixture
      .facts("delivery")
      .find(({ exchangeId }) => exchangeId === sent.messageId);
    assert.equal(before.phase, "submitting");
    const pids = await restart();
    fixture.controls.dropMarker = null;
    held.release.resolve();
    const delivered = await fixture.delivery(sent.messageId, "delivered");
    assert.equal(attempts(delivered.id).length, 1);
    assert.equal(
      fixture.nativeRequests.filter(
        ({ method, params }) =>
          method === "turn/start" &&
          params.toolOutput?.output.includes("CASE_RESPONSE_LOSS"),
      ).length,
      1,
    );
    return {
      ...pids,
      messageId: sent.messageId,
      attempts: attempts(delivered.id),
    };
  });
  await record("crash_before_receipt_commit", async () => {
    const target = await idleThread("receipt-gap target"),
      held = fixture.gate("CASE_RECEIPT_GAP");
    fixture.controls.ack = {
      marker: "CASE_RECEIPT_GAP",
      entered: Promise.withResolvers(),
      release: Promise.withResolvers(),
    };
    const sent = await fixture.chat(sender, target, "CASE_RECEIPT_GAP");
    await until(
      () => fixture.controls.ack.entered.value,
      "native acknowledgement held",
    );
    const before = fixture
      .facts("delivery")
      .find(({ exchangeId }) => exchangeId === sent.messageId);
    assert.equal(before.phase, "submitting");
    const snapshot = await fixture.service.snapshot();
    await fixture.closeClient();
    const lock = new DatabaseSync(ledgerPath);
    lock.exec("BEGIN IMMEDIATE");
    fixture.controls.ack.release.resolve();
    await delay(30);
    process.kill(snapshot.pid, "SIGKILL");
    await until(() => {
      try {
        process.kill(snapshot.pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "locked writer exit");
    lock.exec("ROLLBACK");
    lock.close();
    fixture.controls.ack = null;
    held.release.resolve();
    await fixture.connect();
    const after = await fixture.service.snapshot();
    const delivered = await fixture.delivery(sent.messageId, "delivered");
    assert.equal(attempts(delivered.id).length, 1);
    return {
      before: snapshot.pid,
      after: after.pid,
      messageId: sent.messageId,
      attempts: attempts(delivered.id),
    };
  });
  await record(
    "claude_worker_restart_preserves_archived_delivery",
    async () => {
      const { thread } = await fixture.rpc("thread/start", {
        backendId: "claude",
        cwd: fixture.cwd,
        model: "fixture-model",
        providerId: "fixture",
      });
      const turn = await input(thread.id, "worker restart fixture");
      await done(thread.id, turn.id);
      await fixture.rpc("thread/archive", { threadId: thread.id });
      const sent = await fixture.chat(sender, thread.id, "CASE_WORKER_RESTART");
      await fixture.delivery(sent.messageId, "waiting");
      const backend = (
        await createBackendConfiguration(fixture.config).read()
      ).backends.find(({ id }) => id === "claude");
      const observer = () =>
        createClaudeWorkerAdapter({
          backend,
          config: fixture.config,
          allowUpgrade: false,
          send() {},
          broadcast() {},
        });
      let client = observer();
      await client.connect();
      const before = client.workerPid;
      client.close();
      process.kill(before, "SIGKILL");
      await delay(100);
      client = observer();
      try {
        await client.connect();
        const after = client.workerPid;
        assert.notEqual(before, after);
        await until(
          async () =>
            (await fixture.service.snapshot()).state.params.backends.find(
              ({ id }) => id === "claude",
            )?.ready,
          "Claude reconnect",
        );
        await fixture.rpc("thread/unarchive", { threadId: thread.id });
        const delivered = await fixture.delivery(sent.messageId, "delivered");
        return {
          before,
          after,
          messageId: sent.messageId,
          attempts: attempts(delivered.id),
        };
      } finally {
        client.close();
      }
    },
  );
  await record(
    "backend_replacement_and_same_native_session_isolation",
    async () => {
      const target = await idleThread("same name across instances");
      await fixture.rpc("thread/archive", { threadId: target });
      const oldEndpoint = await fixture.endpoint();
      const first = await fixture.chat(
        sender,
        target,
        "CASE_OLD_INSTANCE",
        "instance-key",
      );
      const waiting = await fixture.delivery(first.messageId, "waiting");
      const replacementUrl =
        fixture.config.upstreamUrl + "/replacement-instance";
      const originalUrl = fixture.config.upstreamUrl;
      const beforePid = (await fixture.service.snapshot()).pid;
      fixture.config.upstreamUrl = replacementUrl;
      await fixture.closeClient();
      await fixture.connect();
      const replacementPid = (await fixture.service.snapshot()).pid;
      assert.notEqual(beforePid, replacementPid);
      const nextEndpoint = await fixture.endpoint();
      assert.notEqual(oldEndpoint.runtimeId, nextEndpoint.runtimeId);
      await fixture.rpc("thread/unarchive", { threadId: target });
      const second = await fixture.chat(
        sender,
        target,
        "CASE_NEW_INSTANCE",
        "instance-key",
      );
      assert.notEqual(first.messageId, second.messageId);
      await fixture.delivery(second.messageId, "delivered");
      assert.equal(
        fixture.facts("delivery").find(({ id }) => id === waiting.id).phase,
        "waiting",
      );
      assert.equal(attempts(waiting.id).length, 0);
      fixture.config.upstreamUrl = originalUrl;
      await fixture.closeClient();
      await fixture.connect();
      await fixture.delivery(first.messageId, "delivered");
      return {
        beforePid,
        replacementPid,
        oldRuntime: oldEndpoint.runtimeId,
        newRuntime: nextEndpoint.runtimeId,
        nativeSession: target,
        oldMessage: first.messageId,
        newMessage: second.messageId,
        oldDeliveryAttempts: attempts(waiting.id),
      };
    },
  );
} finally {
  await writeFile(
    join(output, "proofs.json"),
    JSON.stringify(fixture.proofs, null, 2),
  );
  await writeFile(
    join(output, "native-requests.json"),
    JSON.stringify(fixture.nativeRequests, null, 2),
  );
  await fixture.close();
}
