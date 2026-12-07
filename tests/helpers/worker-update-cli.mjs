#!/usr/bin/env node
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
const version = "1.0.0";
if (process.argv.includes("--version")) {
  console.log(version);
  process.exit();
}
if (process.argv[2] === "usage") {
  console.log(
    JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
  );
  process.exit();
}
if (process.argv.includes("--settings")) {
  const settings = JSON.parse(
    process.argv[process.argv.indexOf("--settings") + 1],
  );
  const child = spawn(settings.statusLine.command, {
    shell: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end(
    JSON.stringify({ email: "update@fixture.invalid", agentState: "idle" }),
  );
  setInterval(() => {}, 1000);
} else {
  const send = (packet) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (!method || id === undefined) return;
    let result = {};
    if (method === "initialize")
      result = {
        protocolVersion: 1,
        agentInfo: { version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      };
    if (method === "session/new") {
      result = {
        sessionId: randomUUID(),
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "fixture-model",
            options: [{ value: "fixture-model", name: "Fixture" }],
          },
        ],
      };
      send({
        method: "session/update",
        params: {
          sessionId: result.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [],
          },
        },
      });
    }
    send({ id, result });
  });
}
