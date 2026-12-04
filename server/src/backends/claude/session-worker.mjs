import {
  enrichSessionMessages,
  enrichSessionTitle,
  readNativeGoalStatus,
  readSessionHistory,
  readSessionTranscript,
  readSubagentTranscript,
  readSubagentHistory,
} from "./native-records.mjs";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { projectSecretaryHistory } from "./secretary-history.mjs";
async function perform({ operation, args }) {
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
      "getSubagentHistory",
      "listSubagents",
      "getNativeGoalStatus",
      "projectSecretaryHistory",
    ].includes(operation)
  )
    throw new Error("未知会话操作");
  let result;
  if (operation === "getSubagentHistory")
    result = await readSubagentHistory(...args);
  else if (operation === "getSubagentMessages")
    result = await readSubagentTranscript(...args);
  else if (operation === "projectSecretaryHistory")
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
  return result;
}

const requests = new Map();
const { createInterface } = await import("node:readline");
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const message = JSON.parse(line);
  const key = JSON.stringify([message.operation, message.args]);
  let operation = requests.get(key);
  if (!operation) {
    operation = perform(message);
    requests.set(key, operation);
    operation
      .finally(() => {
        if (requests.get(key) === operation) requests.delete(key);
      })
      .catch(() => {});
  }
  operation.then(
    (result) =>
      process.stdout.write(JSON.stringify({ id: message.id, result }) + "\n"),
    (error) =>
      process.stdout.write(
        JSON.stringify({ id: message.id, error: error.message }) + "\n",
      ),
  );
}
