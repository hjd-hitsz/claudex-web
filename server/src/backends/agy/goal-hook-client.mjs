import { connectIpc } from "./worker-ipc.mjs";

// Native command hooks are fail-open. The Worker independently checks receipts
// and transcript progress; this client also returns a terminal decision on error.
const [socket, token] = process.argv.slice(2);
let peer, input;
let finished = false;
function output(result) {
  if (finished) return;
  finished = true;
  process.stdout.write(JSON.stringify(result) + "\n");
}
const deny = () =>
  input?.hookEventName === "Stop"
    ? {}
    : { terminationBehavior: "terminate", decision: "deny" };
const timer = setTimeout(() => {
  output(deny());
  peer?.close();
  process.exit(0);
}, 8000);
try {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 1024 * 1024) throw new Error("Hook input exceeds limit");
  }
  peer = await connectIpc(socket);
  input = JSON.parse(raw);
  const result = await peer.call(
    "goal/hook",
    {
      token,
      nativeId: input.conversationId,
      rootNativeId: input.rootConversationId,
      event: input.hookEventName,
      terminationReason: input.terminationReason,
      fullyIdle: input.fullyIdle,
    },
    5000,
  );
  output(result);
} catch (error) {
  await peer
    ?.call(
      "goal/hookFault",
      { token, nativeId: input?.rootConversationId, reason: error.message },
      1000,
    )
    .catch(() => {});
  output(deny());
} finally {
  clearTimeout(timer);
  peer?.close();
}
