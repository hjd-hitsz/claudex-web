import { writePrivateFile } from "../../private-file.mjs";

const chunks = [];
let bytes = 0;
for await (const chunk of process.stdin) {
  bytes += chunk.length;
  if (bytes > 1024 * 1024) throw new Error("agy 状态栏消息过大");
  chunks.push(chunk);
}
const { email, agent_state: agentState } = JSON.parse(
  Buffer.concat(chunks, bytes).toString("utf8"),
);
await writePrivateFile(
  process.argv[2],
  JSON.stringify({
    ...(typeof email === "string" && { email }),
    ...(typeof agentState === "string" && { agentState }),
  }),
);
