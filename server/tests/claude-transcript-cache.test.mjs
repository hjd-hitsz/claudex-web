import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  writeFile,
  appendFile,
  rm,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionReader } from "../src/backends/claude/history.mjs";

test("原生读取复用进程与在途导入，追加、尾行、原地编辑、替换及 sidecar 更新均可恢复", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-transcript-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace"),
    dataDir = join(root, "claude"),
    id = randomUUID();
  const project = join(dataDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const sub = join(project, id, "subagents");
  await mkdir(sub, { recursive: true });
  const row = (uuid, parentUuid, text) => ({
    type: "assistant",
    uuid,
    parentUuid,
    sessionId: id,
    cwd,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      id: "msg-" + uuid,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });
  await writeFile(
    join(project, id + ".jsonl"),
    JSON.stringify(row("main", null, "parent")) + "\n",
  );
  const file = join(sub, "agent-child.jsonl"),
    sidecar = join(sub, "agent-child.meta.json");
  const first = row("first", null, "first response");
  await writeFile(file, JSON.stringify(first) + "\n");
  await writeFile(sidecar, JSON.stringify({ toolUseId: "initial" }));
  const read = createSessionReader({ dataDir });
  t.after(read.close);
  const messages = () => read("getSubagentMessages", id, "child", { dir: cwd });
  const snapshots = await Promise.all(Array.from({ length: 4 }, messages));
  assert.deepEqual(snapshots[0], snapshots[3]);
  assert.equal(snapshots[0][0].parent_tool_use_id, "initial");
  await appendFile(
    file,
    JSON.stringify(row("second", "first", "second response")) + "\n",
  );
  assert.deepEqual(
    (await messages()).map((m) => m.uuid),
    ["first", "second"],
  );
  await writeFile(sidecar, JSON.stringify({ toolUseId: "rebound" }));
  assert.equal((await messages())[0].parent_tool_use_id, "rebound");
  const third = JSON.stringify(row("third", "second", "third response"));
  await appendFile(file, third.slice(0, 30));
  assert.equal((await messages()).length, 2);
  await appendFile(file, third.slice(30) + "\n");
  assert.equal((await messages()).length, 3);
  const edited = {
    ...first,
    message: {
      ...first.message,
      content: [{ type: "text", text: "other response" }],
    },
  };
  await writeFile(file, JSON.stringify(edited) + "\n");
  assert.equal((await messages())[0].message.content[0].text, "other response");
  await rename(file, file + ".previous");
  await writeFile(file, JSON.stringify(row("new", null, "replacement")) + "\n");
  assert.equal((await messages())[0].uuid, "new");
  await rm(file);
  await assert.rejects(messages(), /不存在/);
  await writeFile(file, JSON.stringify(first) + "\n");
  assert.equal((await messages())[0].uuid, "first");
});
