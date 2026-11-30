import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createSessionReader } from "../../server/src/backends/claude/history.mjs";
import { createClaudeSessions } from "../../server/src/backends/claude/sessions.mjs";
import { createStorage } from "../../server/src/backends/storage.mjs";

const root = await mkdtemp(join(tmpdir(), "claude-history-helper-"));
const cwd = join(root, "workspace");
const id = randomUUID();
const agentIds = ["alpha", "bravo", "charlie"];
const userId = randomUUID();

async function fixture(label) {
  const dataDir = join(root, label);
  const project = join(dataDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const subagents = join(project, id, "subagents");
  await mkdir(join(subagents, "nested"), { recursive: true });
  const write = (path, entries) =>
    writeFile(
      path,
      entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
  const message = (type, content, fields = {}) => ({
    type,
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: id,
    cwd,
    timestamp: "2025-01-01T00:00:00.000Z",
    message: { role: type, content },
    ...fields,
  });
  await write(join(project, id + ".jsonl"), [
    message("user", label + " user", { uuid: userId }),
    message(
      "assistant",
      agentIds.map((agentId) => ({
        type: "tool_use",
        name: "Agent",
        id: "tool-" + agentId,
        input: { prompt: label + " " + agentId },
      })),
      { parentUuid: userId },
    ),
  ]);
  for (const [index, agentId] of agentIds.entries()) {
    const base = join(
      subagents,
      index === 1 ? "nested" : "",
      "agent-" + agentId,
    );
    const first = message("user", label + " " + agentId, {
      agentId,
      isSidechain: true,
    });
    await write(base + ".jsonl", [
      first,
      message("assistant", [{ type: "text", text: label + " child" }], {
        parentUuid: first.uuid,
        agentId,
        isSidechain: true,
      }),
    ]);
    await writeFile(
      base + ".meta.json",
      JSON.stringify({ toolUseId: "tool-" + agentId }),
    );
  }
  const readSession = createSessionReader({ dataDir });
  const sessions = createClaudeSessions({
    config: {},
    storage: createStorage(join(dataDir, "index.json"), {
      sessions: {
        [id]: {
          id,
          cwd,
          initialized: true,
          historySearchAll: label === "root-b",
        },
      },
    }),
    readSession,
    runtime: { running: new Map() },
  });
  return { label, sessions };
}

async function read({ label, sessions }) {
  const start = performance.now();
  const [turn] = await sessions.turns(id);
  assert.equal(turn.items[0].content[0].text, label + " user");
  const prompts = turn.items
    .filter(({ type }) => type === "subAgentActivity")
    .map(({ prompt }) => prompt)
    .sort();
  assert.deepEqual(
    prompts,
    agentIds.map((agentId) => label + " " + agentId),
  );
  console.log(
    JSON.stringify({
      root: label,
      agents: prompts,
      main: turn.items[0].content[0].text,
      elapsedMs: Math.round(performance.now() - start),
    }),
  );
}

await mkdir(cwd);
try {
  const fixtures = [await fixture("root-a")];
  if (process.argv.includes("--parallel"))
    fixtures.push(await fixture("root-b"));
  try {
    if (process.argv.includes("--list")) {
      const { sessions } = fixtures[0];
      assert.deepEqual(
        (await sessions.request("thread/list", {})).data.map(
          (thread) => thread.id,
        ),
        [id],
      );
      console.log(JSON.stringify({ "thread/list": 1 }));
    } else {
      await Promise.all(fixtures.map(read));
    }
  } finally {
    fixtures.forEach(({ sessions }) => sessions.close());
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
