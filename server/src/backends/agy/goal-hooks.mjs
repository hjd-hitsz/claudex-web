import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { writePrivateFile } from "../../private-file.mjs";

export const goalHookEvents = [
  "PreInvocation",
  "PostInvocation",
  "PreToolUse",
  "Stop",
];
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

export async function installGoalHooks(directory, socket, token) {
  await mkdir(join(directory, ".agents"), { recursive: true, mode: 0o700 });
  const client = fileURLToPath(
    new URL("./goal-hook-client.mjs", import.meta.url),
  );
  const command = [process.execPath, client, socket, token]
    .map(quote)
    .join(" ");
  const events = Object.fromEntries(
    goalHookEvents.map((event) => [
      event,
      event === "PreToolUse"
        ? [{ matcher: "*", hooks: [{ type: "command", command }] }]
        : [{ type: "command", command }],
    ]),
  );
  await writePrivateFile(
    join(directory, ".agents/hooks.json"),
    JSON.stringify({ "claudex-goal": events }),
  );
}

// All terminal paths converge here. A native hook termination can never be
// countermanded by Stop's audit continuation (TERMINAL_CUSTOM_HOOK guard).
export function goalHookDecision({
  event,
  active,
  waiting,
  terminationReason,
  audit,
}) {
  if (event === "Stop")
    return active && !waiting && terminationReason !== "TERMINAL_CUSTOM_HOOK"
      ? { decision: "continue", reason: audit }
      : {};
  if (!active || waiting)
    return event === "PreToolUse"
      ? { decision: "deny", reason: "Goal execution is suspended" }
      : { terminationBehavior: "terminate" };
  if (event === "PreToolUse") return { decision: "allow" };
  return {};
}

export const newHookToken = () => randomUUID();
