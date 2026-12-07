import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Run the real CLI against a loopback Messages fixture with independent native
// storage. No user credentials, desktop session or installed service are used.
const repo = process.cwd();
const executable = process.env.CLAUDE_EXECUTABLE || "claude";
const root = resolve(
  process.env.CLAUDE_BG_EVIDENCE_DIR ||
    `.cache/claude-background-recovery/${Date.now()}`,
);
const nativePath = process.env.PATH;
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, {
  PATH: nativePath,
  HOME: join(root, "home"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  TMPDIR: join(root, "tmp"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  TERM: "dumb",
  LANG: "C.UTF-8",
});
for (const key of [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "TMPDIR",
])
  await mkdir(process.env[key], { recursive: true });
const load = (path) => import(pathToFileURL(join(repo, path)));
const { createClaudeRuntime } = await load(
  "server/src/backends/claude/runtime.mjs",
);
const { createStorage } = await load("server/src/backends/storage.mjs");
const { createCompactions } = await load("server/src/compaction.mjs");
const { messagesServer } = await load(
  "tests/helpers/claude-messages-server.mjs",
);
const { recoverClaudeSessions } = await load(
  "server/src/backends/claude/recovery.mjs",
);
const { createBackgroundTasks } = await load(
  "server/src/backends/claude/background-tasks.mjs",
);
const log = (name, data) =>
  appendFile(join(root, name), JSON.stringify(data) + "\n");
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

async function identity(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      pid,
      state: fields[0],
      parentPid: Number(fields[1]),
      pgid: Number(fields[2]),
      startTime: fields[19],
      bootId: (
        await readFile("/proc/sys/kernel/random/boot_id", "utf8")
      ).trim(),
    };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes(error.code)) return null;
    throw error;
  }
}
async function alive(expected) {
  const current = expected && (await identity(expected.pid));
  return Boolean(
    current &&
    current.startTime === expected.startTime &&
    current.bootId === expected.bootId &&
    current.pgid === expected.pgid &&
    !["Z", "X"].includes(current.state),
  );
}
async function until(predicate, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`等待超时：${label}`);
}

async function scenario(retainOwners) {
  const label = retainOwners ? "owners-present" : "owners-lost";
  const dir = join(root, label);
  const cwd = join(dir, "workspace");
  await mkdir(cwd, { recursive: true });
  let launched = false;
  const service = await messagesServer((body) => {
    if (!launched && body.tools?.some((tool) => tool.name === "Bash")) {
      launched = true;
      return [1, 2].map((n) => ({
        type: "tool_use",
        id: `recovery_fixture_${n}`,
        name: "Bash",
        input: {
          description: `Recovery isolation task ${n}`,
          run_in_background: true,
          command:
            `node -e ${quote('require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)')} ` +
            quote(join(cwd, `task-${n}.pid`)),
        },
      }));
    }
    return [{ type: "text", text: "RECOVERY_FIXTURE_PAUSED" }];
  });
  const id = randomUUID();
  const storage = createStorage(join(dir, "index.json"), {
    sessions: {
      [id]: {
        id,
        cwd,
        providerId: "fixture",
        model: "fixture-model",
        turns: {},
        queue: [],
      },
    },
  });
  const events = [];
  const pendingLogs = [];
  const broadcast = (event) => {
    events.push(event);
    pendingLogs.push(log(`${label}-events.jsonl`, event));
  };
  const runtime = createClaudeRuntime({
    backend: {
      id: "claude",
      executable,
      dataDir: join(dir, "native"),
      stateDir: join(dir, "state"),
      args: [],
    },
    storage,
    providers: {
      get: async () => ({
        id: "fixture",
        protocol: "messages_compatible",
        baseUrl: service.url,
        apiKey: "isolated-placeholder",
        models: ["fixture-model"],
      }),
    },
    broadcast,
    compactions: createCompactions(broadcast),
    questions: new Map(),
    observeMessage: async (_, event) => log(`${label}-sdk.jsonl`, event),
  });
  let native;
  let identities = [];
  let ids = [];
  try {
    const { turn } = await runtime.enqueue(id, {
      input: [{ type: "text", text: "Start two independent background tasks" }],
    });
    await until(
      () =>
        events.some(
          (e) => e.method === "turn/completed" && e.params.turn.id === turn.id,
        ),
      "首轮结束",
    );
    assert.equal(
      events.find((e) => e.method === "turn/completed").params.turn.status,
      "completed",
    );
    native = runtime.queries.get(id);
    const original = (await storage.read()).sessions[id];
    ids = [1, 2].map(
      (n) =>
        Object.values(original.backgroundTasks).find(
          (task) => task.description === `Recovery isolation task ${n}`,
        ).task_id,
    );
    for (const n of [1, 2]) {
      const pid = Number(await readFile(join(cwd, `task-${n}.pid`), "utf8"));
      identities.push(await identity(pid));
    }
    const owner = await identity(native.child.pid);
    const before = await Promise.all(identities.map(alive));
    assert.deepEqual(before, [true, true]);
    assert.equal(await alive(owner), true);
    // Same fault injection as bg-compare: recover persisted state while the
    // isolated CLI runs, then optionally replace the in-memory owners map.
    // Include the pre-fix persisted shape to check upgrades of old records.
    await storage.update((data) => {
      for (const taskId of ids)
        Object.assign(data.sessions[id].backgroundTasks[taskId], {
          nativeProcess: original.nativeProcess,
          nativeChildren: original.nativeChildren,
        });
      return data;
    });
    await recoverClaudeSessions(storage);
    const recovered = (await storage.read()).sessions[id];
    const tasks = retainOwners
      ? runtime.tasks
      : createBackgroundTasks({
          storage,
          save: (tid, update) =>
            storage.update((data) => ({
              ...data,
              sessions: { ...data.sessions, [tid]: update(data.sessions[tid]) },
            })),
          emit: (method, params) => broadcast({ method, params }),
        });
    let cancelError = null;
    try {
      await tasks.handlers.get("thread/backgroundTasks/cancel")({
        threadId: id,
        taskId: ids[0],
      });
    } catch (error) {
      cancelError = error.message;
    }
    if (retainOwners) {
      assert.equal(cancelError, null);
      await until(
        async () => !(await alive(identities[0])),
        "第一条任务单独停止",
      );
    } else assert.match(cancelError, /状态未知.*无法单独停止/);
    const after = await Promise.all(identities.map(alive));
    assert.deepEqual(after, retainOwners ? [false, true] : [true, true]);
    assert.equal(await alive(owner), true);
    const listed = await tasks.handlers.get("thread/backgroundTasks/list")({
      threadId: id,
    });
    if (!retainOwners)
      assert.deepEqual(
        listed.tasks.map((task) => task.status),
        ["unknown", "unknown"],
      );
    const result = {
      label,
      retainOwners,
      requestedCancel: ids[0],
      otherTask: ids[1],
      identities,
      owner,
      before,
      after,
      ownerAliveAfter: await alive(owner),
      cancelError,
      recoveredTasks: recovered.backgroundTasks,
      listed,
      afterTasks: (await storage.read()).sessions[id].backgroundTasks,
    };
    await writeFile(
      join(dir, "result.json"),
      JSON.stringify(result, null, 2) + "\n",
    );
    console.log(
      `${label}: before=${JSON.stringify(before)} after=${JSON.stringify(after)} ownerAlive=true cancel=${cancelError || "stopped"}`,
    );
    return result;
  } finally {
    // Tear down only fixture tasks using the still-connected native SDK.
    for (const taskId of ids)
      await native?.query.stopTask(taskId).catch(() => {});
    runtime.close();
    await Promise.allSettled(native ? [native.done] : []);
    for (const expected of identities)
      if (await alive(expected)) process.kill(expected.pid, "SIGKILL");
    await service.close();
    await Promise.all(pendingLogs);
    await writeFile(
      join(dir, "model.json"),
      JSON.stringify(service.requests, null, 2) + "\n",
    );
  }
}

const results = [];
for (const retainOwners of [true, false])
  results.push(await scenario(retainOwners));
const sourceHashes = {};
for (const file of [
  "background-tasks.mjs",
  "recovery.mjs",
  "process-ownership.mts",
]) {
  sourceHashes[file] = createHash("sha256")
    .update(await readFile(join(repo, "server/src/backends/claude", file)))
    .digest("hex");
}
await writeFile(
  join(root, "summary.json"),
  JSON.stringify(
    {
      cliVersion: execFileSync(executable, ["--version"], {
        encoding: "utf8",
      }).trim(),
      sdkVersion: JSON.parse(
        await readFile(
          join(
            repo,
            "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
          ),
          "utf8",
        ),
      ).version,
      evidence:
        "Real CLI/SDK and real Node processes; loopback deterministic model responses; no systemd manager",
      sourceHashes,
      results,
    },
    null,
    2,
  ) + "\n",
);
console.log(`Claude background recovery passed; evidence=${root}`);
