import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createBackgroundJobs } from "../../packages/background-terminal/background-jobs.mjs";
import { socketPath } from "../../packages/background-terminal/client.mjs";
import { createAgyAdapter } from "../../server/src/backends/agy/adapter.mjs";
import { createConfiguredAgyStore } from "../../server/src/backends/agy/session-store.mjs";
import { createAcpClient } from "../../server/src/backends/agy/acp-client.mjs";
import { readConfig } from "../../server/src/config.mjs";
import { validateBackend } from "../../server/src/backends/configuration.mjs";
import { runtimeIdentity } from "../../server/src/conversation-manager/address.mjs";

export async function agyTaskStopFixture() {
  const root = await mkdtemp("/tmp/agy-single-stop-");
  const cleanups = [() => rm(root, { recursive: true, force: true })];
  async function dispose() {
    const errors = [];
    for (const close of cleanups.splice(0).reverse())
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length)
      throw new AggregateError(errors, "fixture cleanup failed");
  }
  try {
    const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
    const directory = join(root, "tasks");
    await mkdir(directory, { mode: 0o700 });
    const config = readConfig({
      CLAUDEX_WEB_CONFIG_DIR: join(root, "web"),
      CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      DEFAULT_CWD: root,
      CLAUDEX_BACKGROUND_TASKS_DIR: directory,
    });
    const jobs = await createBackgroundJobs({
      directory,
      readThread: async () => ({ cwd: root }),
    });
    cleanups.push(() => jobs.close());
    const calls = [];
    const server = createServer(async (req, res) => {
      try {
        const { method, params } = JSON.parse(
          Buffer.concat(await Array.fromAsync(req)).toString(),
        );
        calls.push({ method, ...params });
        assert.equal(method, "tool");
        assert.equal(params.expectedUpstream, new URL(config.upstreamUrl).href);
        res.end(JSON.stringify(await jobs.tool(params)));
      } catch (e) {
        res.writeHead(500).end(JSON.stringify({ error: e.message }));
      }
    });
    server.listen(socketPath(directory));
    await once(server, "listening");
    cleanups.push(() => new Promise((r) => server.close(r)));
    const trace = join(root, "native.jsonl");
    const cli = join(root, "agy");
    await writeFile(
      cli,
      `#!/bin/sh\nif [ "$1" = --version ]; then echo synthetic-acp-v1; exit 0; fi\nexec env -i HOME=${quote(root)} PATH=${quote(process.env.PATH)} ${quote(process.execPath)} ${quote(resolve("tests/helpers/agy-task-stop-cli.mjs"))} ${quote(trace)}\n`,
      { mode: 0o700 },
    );
    const native = createAcpClient({
      executable: cli,
      cwd: root,
      proxy: { mode: "off" },
      onRequest() {
        throw new Error("unexpected native request");
      },
    });
    cleanups.push(async () => {
      native.close();
      await native.exited;
    });
    const initialized = await native.call("initialize", { protocolVersion: 1 });
    const session = await native.call("session/new", {
      cwd: root,
      mcpServers: [],
    });
    const backend = {
      id: "agy",
      type: "agy",
      executable: cli,
      args: [],
      proxy: { mode: "off" },
      stateDir: join(root, "state"),
      dataDir: join(root, "native"),
    };
    const store = createConfiguredAgyStore(backend, config);
    let adapter;
    cleanups.push(() => (adapter ? adapter.close() : store.close?.()));
    const nativeLog = join(root, "native.log");
    await writeFile(nativeLog, "NATIVE_SESSION_INTACT\n");
    const runtimeId = runtimeIdentity(
      validateBackend({ id: "codex", type: "codex" }, config),
    );
    await store.change((data) => {
      data.sessions.main = {
        id: "main",
        cwd: root,
        name: "AGY 单项停止验证",
        turns: [],
        nativeTasks: {
          native: {
            id: "native",
            kind: "daemon",
            title: "原生后台任务",
            status: "unknown",
            logPath: nativeLog,
          },
        },
      };
      data.tasks.managed = {
        id: "managed",
        parentId: "main",
        target: "codex",
        status: "completed",
        steps: [],
        executor: { runtimeId, threadId: "executor" },
      };
    });
    adapter = createAgyAdapter({
      backend,
      config,
      version: { version: "fixture" },
      socket: join(root, "unused.sock"),
      emit() {},
    });
    await adapter.connect();
    const release = join(root, "finish-second");
    const start = async (title, second) => {
      const body = `console.log(JSON.stringify({title:${JSON.stringify(title)},pid:process.pid,startedAt:Date.now()}));setInterval(()=>{${second ? `if(require("node:fs").existsSync(${JSON.stringify(release)})){console.log("SECOND_DONE");process.exit(0);}` : 'console.log("FIRST_ALIVE");'}},100)`;
      return (
        await jobs.tool({
          name: "background_start",
          threadId: "executor",
          callId: title,
          args: {
            title,
            command: `exec env -i HOME=${quote(root)} ${quote(process.execPath)} -e ${quote(body)}`,
            check_after_ms: 120000,
          },
        })
      ).job;
    };
    const first = await start("第一项：停止目标", false),
      second = await start("第二项：保留并完成", true);
    const deadline = Date.now() + 5000;
    for (const job of [first, second]) {
      while (
        !(await jobs.read("executor", job.id)).output.includes(job.title)
      ) {
        assert(Date.now() < deadline, "background child did not start");
        await delay(20);
      }
    }
    return {
      root,
      config,
      backend,
      store,
      adapter,
      jobs,
      calls,
      native,
      initialized,
      session,
      first,
      second,
      request: (method, params = {}) =>
        adapter.request(method, { threadId: "main", ...params }),
      release: () => writeFile(release, "finish"),
      nativeAlive: () =>
        native.call("session/load", {
          sessionId: session.sessionId,
          cwd: root,
          mcpServers: [],
        }),
      trace: async () =>
        (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse),
      close: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
