import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createAcpClient } from "../../server/src/backends/agy/acp-client.mjs";
import { readNativeGoalState } from "../../server/src/backends/agy/goal-native.mjs";

const output = resolve(
  process.env.AGY_GOAL_OUTPUT || ".cache/agy-recovery-fixes/legacy",
);
const home = join(output, "home");
await mkdir(join(home, ".gemini/antigravity-cli"), { recursive: true });
await writeFile(
  join(home, ".gemini/antigravity-cli/settings.json"),
  JSON.stringify({ modelProvider: "gemini", auth: { type: "gemini-api-key" } }),
);
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: join(output, "config"),
  XDG_DATA_HOME: join(output, "data"),
  XDG_STATE_HOME: join(output, "state"),
  XDG_CACHE_HOME: join(output, "cache"),
  GEMINI_API_KEY: "isolated",
  AGY_DISABLE_TELEMETRY: "1",
});
const requests = [],
  events = [];
let phase = "native-goal";
const model = createServer(async (req, res) => {
  const body = JSON.parse(
    Buffer.concat(await Array.fromAsync(req)).toString() || "{}",
  );
  const gen = /generatecontent/i.test(req.url);
  const title = JSON.stringify(body.systemInstruction).includes(
    "conversation title generator",
  );
  if (gen && !title) requests.push({ phase, body });
  const result = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              text: title
                ? "Native goal fixture"
                : phase === "cancel"
                  ? "已取消目标\n<!-- GOAL_CANCELLED -->"
                  : "PENDING_NATIVE_GOAL",
            },
          ],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 200,
      candidatesTokenCount: 10,
      totalTokenCount: 210,
    },
  };
  res.setHeader(
    "content-type",
    /stream/i.test(req.url) ? "text/event-stream" : "application/json",
  );
  res.end(
    /stream/i.test(req.url)
      ? "data: " + JSON.stringify(result) + "\n\n"
      : JSON.stringify(gen ? result : { totalTokens: 200 }),
  );
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:" + model.address().port;
const executable = execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
const client = createAcpClient({
  executable,
  cwd: output,
  proxy: { mode: "off" },
  onUpdate: (p) => events.push(p),
});
try {
  await client.call("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "isolated-goal-cleanup", version: "1" },
  });
  const session = await client.call("session/new", {
    cwd: output,
    mcpServers: [],
  });
  const prompt = (text) =>
    client.call("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text }],
    });
  const first = await prompt("/goal 核对原生目标恢复行为");
  const native = await readNativeGoalState(session.sessionId, home);
  assert.ok(native?.objective, "native slash intent persists");
  phase = "ordinary";
  const ordinary = await prompt("输出普通提示的结果。");
  const stillActive = await readNativeGoalState(session.sessionId, home);
  assert.equal(stillActive?.objective, native.objective);
  phase = "cancel";
  await prompt("结束当前目标，报告取消证据。");
  const cancelled = await readNativeGoalState(session.sessionId, home);
  assert.equal(cancelled.retired, true);
  const proof = {
    version: execFileSync(executable, ["--version"], {
      encoding: "utf8",
    }).trim(),
    realCli: true,
    realModel: false,
    first,
    ordinary,
    ordinaryModelCalls: requests.filter((r) => r.phase === "ordinary").length,
    nativeGoalAfterOrdinary: stillActive,
    cancellation: cancelled,
    ordinaryContainsGoalContext: JSON.stringify(
      requests.filter((r) => r.phase === "ordinary"),
    ).includes(native.objective),
  };
  await writeFile(join(output, "results.json"), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
} finally {
  client.close();
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
  await writeFile(join(output, "wire.json"), JSON.stringify(events, null, 2));
  await writeFile(
    join(output, "requests.json"),
    JSON.stringify(requests, null, 2),
  );
}
