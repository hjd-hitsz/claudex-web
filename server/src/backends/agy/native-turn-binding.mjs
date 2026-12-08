import { createHash } from "node:crypto";

const normalized = (text) => text.trim().replace(/\s+/g, " ");
const digest = (text) =>
  createHash("sha256").update(normalized(text)).digest("hex");
const promptText = (blocks) =>
  blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join(" ");

// Saved before ACP submission so a busy native database can be reconciled later.
export function nativeInputReceipt(entry, turn, blocks, snapshot) {
  return {
    nativeId: entry.nativeId,
    afterIndex:
      snapshot.status === "ready" ? (snapshot.steps.at(-1)?.index ?? -1) : null,
    submittedAt: Date.now() / 1000,
    textSha256: digest(promptText(blocks)),
    turnId: turn.id,
  };
}

export function bindNativeTurns(session, snapshot) {
  let changed = false;
  for (const turn of session.turns) {
    if (turn.trigger === "native_background" || turn.nativeExecution?.runId)
      continue;
    const receipt = turn.nativeInput;
    if (
      receipt &&
      (receipt.nativeId !== session.nativeId || receipt.turnId !== turn.id)
    )
      continue;
    const content = promptText(
      (turn.items || []).flatMap((i) =>
        i.type === "userMessage" ? i.content || [] : [],
      ),
    );
    const calls = (turn.items || [])
      .filter((i) => i.type === "mcpToolCall")
      .map((i) => i.id);
    const next = session.turns.find((t) => t.startedAt > turn.startedAt);
    const candidates = snapshot.steps.filter((input) => {
      if (input.type !== 14 || !input.runId || !input.trajectoryId)
        return false;
      if (
        session.turns.some(
          (t) =>
            t.nativeExecution?.runId === input.runId &&
            t.nativeExecution?.trajectoryId === input.trajectoryId,
        )
      )
        return false;
      if (receipt?.afterIndex != null && input.index <= receipt.afterIndex)
        return false;
      const start = receipt?.submittedAt ?? turn.startedAt;
      if (start != null && (!input.startedAt || input.startedAt < start))
        return false;
      const end = next?.startedAt ?? turn.completedAt;
      if (end != null && input.startedAt > end) return false;
      if (receipt) return digest(input.inputText || "") === receipt.textSha256;
      return (
        (content &&
          normalized(input.inputText || "") === normalized(content)) ||
        calls.some((id) =>
          snapshot.steps.some(
            (s) =>
              s.runId === input.runId &&
              s.trajectoryId === input.trajectoryId &&
              s.callId === id,
          ),
        )
      );
    });
    if (candidates.length !== 1) continue;
    const input = candidates[0];
    turn.nativeExecution = {
      nativeId: session.nativeId,
      runId: input.runId,
      trajectoryId: input.trajectoryId,
      startIndex: input.index,
      bindingEvidence: {
        kind: receipt ? "submitted_input" : "persisted_turn",
        turnId: turn.id,
        inputSha256: digest(input.inputText || ""),
        inputStartedAt: input.startedAt,
        ...(calls.length && { toolCallIds: calls }),
      },
    };
    changed = true;
  }
  return changed;
}

export function nativeStepStatus(status) {
  if (status === 3) return "completed";
  if (status === 4 || status === 7) return "failed";
  if (status === 5 || status === 6) return "cancelled";
  return status > 2 ? "completed" : "running";
}

export function nativeRunTerminal(snapshot, rows, suspended = false) {
  const last = rows.at(-1);
  if (suspended) return "interrupted";
  if (
    !snapshot.idle ||
    !rows.length ||
    !rows.every((s) => nativeStepStatus(s.status) !== "running")
  )
    return "inProgress";
  if (
    last.type === 15 &&
    last.status === 3 &&
    last.completedAt &&
    !last.hasCalls
  )
    return "completed";
  const statuses = rows.map((s) => nativeStepStatus(s.status));
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("cancelled")) return "interrupted";
  return "inProgress";
}
