#!/usr/bin/env node
// Deterministic Claude control protocol peer for deployment verification.
import { createInterface } from "node:readline";
import { readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv.includes("--version")) {
  console.log("2.1.100 (Claude Code)");
  process.exit();
}
if (process.argv[2] === "plugin") {
  console.log("[]");
  process.exit();
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const packet = JSON.parse(line);
  if (packet.type !== "control_request") return;
  const scenario = JSON.parse(readFileSync("scenario.json", "utf8"));
  const provider = process.env.ANTHROPIC_API_KEY === "fixture-api-key";
  const subtype = packet.request.subtype;
  appendFileSync("rpc.jsonl", JSON.stringify({ subtype, provider }) + "\n");
  const reject =
    provider && scenario.mode === "reject" && subtype === "list_models";
  const replies = {
    initialize: {
      commands: [],
      agents: [],
      account: { tokenSource: "none", apiProvider: "firstParty" },
    },
    list_models: {
      models:
        provider && scenario.mode === "malformed"
          ? {}
          : [{ value: "fixture-model" }],
    },
    mcp_status: { mcpServers: [] },
    file_suggestions: { suggestions: [], cwd: process.cwd() },
  };
  console.log(
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: reject ? "error" : "success",
        request_id: packet.request_id,
        ...(reject
          ? { error: "fixture RPC denied" }
          : { response: replies[subtype] || {} }),
      },
    }),
  );
});
