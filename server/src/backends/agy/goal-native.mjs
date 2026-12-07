import { homedir } from "node:os";
import { join } from "node:path";
import { goalTranscript, fileVersion } from "./goal-transcript.mjs";
import { nativePath } from "./tmp_function/native-history-index.mjs";
import { backgroundTaskActive } from "../../../../shared/background-task-state.mjs";

// A goal gate may leave a native completion notification pending. Native idle,
// completed steps and terminal tasks prove that this bounded generation is
// suspended by policy; any newer native step invalidates the gate receipt.
export function goalNativeIdle(
  snapshot,
  session,
  tasks = session.nativeTasks ?? {},
) {
  const gate = session.goalNativeGate;
  if (!gate?.nativeId || gate.throughIndex == null) return false;
  return (
    gate.nativeId === session.nativeId &&
    snapshot.status === "ready" &&
    snapshot.idle &&
    gate.throughIndex >= (snapshot.steps.at(-1)?.index ?? -1) &&
    snapshot.steps.every((s) => s.status === 3) &&
    Object.values(tasks).every((t) => !backgroundTaskActive(t.status))
  );
}

// AGY 1.5.25 persists slash expansion in USER_EXPLICIT transcript entries.
// Only native MODEL responses retire that intent; quoted/tool markers are ignored.
export async function readNativeGoal(nativeId, home = homedir()) {
  const state = await readNativeGoalState(nativeId, home);
  return state?.retired ? null : state;
}

const states = new Map();
export async function readNativeGoalState(nativeId, home = homedir()) {
  if (!/^[a-f0-9-]{36}$/i.test(nativeId ?? "")) return null;
  const directory = join(home, ".gemini", "antigravity-cli");
  const path = nativePath(
    directory,
    `brain/${nativeId}/.system_generated/logs/transcript.jsonl`,
  );
  if (!path) return null;
  const version = fileVersion(path);
  if (states.get(path)?.version === version) return states.get(path).goal;
  let goal = null;
  for (const row of goalTranscript(path).rows) {
    if (row.status !== "DONE") continue;
    if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT") {
      const request =
        /^<USER_REQUEST>\s*\/goal\s+([\s\S]*?)\s*<\/USER_REQUEST>/.exec(
          row.content ?? "",
        );
      if (request && row.content.includes("/goal is a [Slash Command]:"))
        goal = {
          objective: request[1].slice(0, 4000),
          nativeId,
          inputStep: row.step_index,
        };
    }
    if (
      row.type === "PLANNER_RESPONSE" &&
      row.source === "MODEL" &&
      /<!-- GOAL_(?:COMPLETE|CANCELLED) -->/.test(row.content ?? "") &&
      !/^\s*(?:>|```)/m.test(row.content ?? "") &&
      goal
    )
      goal = { ...goal, retired: true, terminalStep: row.step_index };
  }
  states.set(path, { version, goal });
  if (states.size > 256) states.delete(states.keys().next().value);
  return goal;
}
