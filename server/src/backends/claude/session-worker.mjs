import {
  enrichSessionMessages,
  enrichSessionTitle,
  readNativeGoalStatus,
  readSessionHistory,
  readSessionTranscript,
} from "./native-records.mjs";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { projectSecretaryHistory } from "./secretary-history.mjs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  const { operation, args } = JSON.parse(
    Buffer.concat(chunks).toString("utf8"),
  );
  if (
    ![
      "listSessions",
      "getSessionInfo",
      "getSessionMessages",
      "getSessionHistory",
      "forkSession",
      "renameSession",
      "deleteSession",
      "getSubagentMessages",
      "listSubagents",
      "getNativeGoalStatus",
      "projectSecretaryHistory",
    ].includes(operation)
  )
    throw new Error("未知会话操作");
  let result;
  if (operation === "projectSecretaryHistory")
    result = await projectSecretaryHistory(...args);
  else if (operation === "getNativeGoalStatus")
    result = await readNativeGoalStatus(...args);
  else if (operation === "getSessionHistory")
    result = await readSessionHistory(...args);
  else if (
    operation === "getSessionMessages" &&
    args[1]?.includeCompactedHistory
  ) {
    const { includeCompactedHistory, ...options } = args[1];
    result = await readSessionTranscript(args[0], options);
  } else {
    result = await sdk[operation](...args);
    if (["getSessionMessages", "getSubagentMessages"].includes(operation))
      result = await enrichSessionMessages(operation, args, result);
    if (operation === "getSessionInfo")
      result = await enrichSessionTitle(result, args[1], args[2]);
    if (operation === "listSessions")
      for (const [index, info] of result.entries())
        result[index] = await enrichSessionTitle(
          info,
          args[0],
          args[1]?.[info.sessionId],
        );
  }
  process.stdout.write(JSON.stringify({ result }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.message }));
}
