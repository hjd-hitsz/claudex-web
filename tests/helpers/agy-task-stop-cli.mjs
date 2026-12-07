import { createInterface } from "node:readline";
import { appendFile } from "node:fs/promises";

// ACP v1 synthetic session sentinel. The fixture has no account or model access.
const [trace] = process.argv.slice(2);
const sessionId = "synthetic-native-session";
const send = (value) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const request = JSON.parse(line);
  await appendFile(
    trace,
    JSON.stringify({ direction: "in", ...request }) + "\n",
  );
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize")
    result = {
      protocolVersion: 1,
      agentInfo: { version: "synthetic-acp-v1" },
      agentCapabilities: { sessionCapabilities: { load: {} } },
    };
  else if (["session/new", "session/load"].includes(request.method))
    result = { sessionId, pid: process.pid, alive: true };
  else {
    send({
      id: request.id,
      error: { code: -32601, message: "Method not found: " + request.method },
    });
    return;
  }
  send({ id: request.id, result });
});
