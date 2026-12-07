import {
  fileVersion,
  goalTranscript,
  goalReadMetrics,
} from "./goal-transcript.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nativePath } from "./tmp_function/native-history-index.mjs";

const evidenceCache = new Map();
const nativeIdPattern = /^[a-f0-9-]{36}$/i;
const validCount = (n) => Number.isSafeInteger(n) && n >= 0;

// Paths always come from the native profile and a validated conversation ID.
// Hook-supplied transcriptPath/artifactDirectoryPath are deliberately discarded.
export function readGoalEvidence(nativeId, home = homedir()) {
  const directory = join(home, ".gemini", "antigravity-cli");
  const calls = [],
    children = [],
    errors = [];
  let cursor = -1,
    latestInputStep = -1;
  if (!nativeIdPattern.test(nativeId ?? ""))
    return { status: "missing", calls: [], children: [], cursor: -1 };
  try {
    const path = nativePath(
      directory,
      `brain/${nativeId}/.system_generated/logs/transcript.jsonl`,
    );
    if (!path)
      return { status: "missing", calls: [], children: [], cursor: -1 };
    const index = nativePath(directory, "conversation_summaries.db");
    const version = [
      fileVersion(path),
      fileVersion(index),
      fileVersion(index + "-wal"),
    ].join("|");
    const cached = evidenceCache.get(path);
    if (cached?.version === version) return cached.result;
    for (const row of goalTranscript(path).rows) {
      if (!Number.isSafeInteger(row.step_index) || row.step_index < 0)
        throw new Error("transcript 缺少 step_index");
      cursor = Math.max(cursor, row.step_index);
      if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT")
        latestInputStep = row.step_index;
      if (row.status !== "DONE") continue;
      if (
        row.type === "ERROR_MESSAGE" &&
        row.source === "SYSTEM" &&
        typeof row.error === "string"
      )
        errors.push({ step: row.step_index, message: row.error });
      if (
        row.type === "PLANNER_RESPONSE" ||
        Object.hasOwn(row, "input_tokens")
      ) {
        const rawUsage = {
          input: row.input_tokens ?? null,
          output: row.output_tokens ?? null,
          cache: row.cache_read_tokens ?? null,
          thought: row.thought_tokens ?? null,
        };
        const complete =
          validCount(rawUsage.input) && validCount(rawUsage.output);
        calls.push({
          nativeId,
          step: row.step_index,
          identity:
            row.model_call_id ??
            row.request_id ??
            JSON.stringify([row.model ?? null, row.created_at ?? null]),
          raw: rawUsage,
          tokens: complete
            ? rawUsage.input + rawUsage.output
            : validCount(rawUsage.input) || validCount(rawUsage.output)
              ? (validCount(rawUsage.input) ? rawUsage.input : 0) +
                (validCount(rawUsage.output) ? rawUsage.output : 0)
              : null,
          completeness: complete ? "ready" : "missing",
          source: row.type === "PLANNER_RESPONSE" ? "transcript" : "compaction",
          content: row.source === "MODEL" ? row.content : null,
          hasCalls: Boolean(row.tool_calls?.length),
          tools: row.tool_calls?.map((c) => c.name) ?? [],
        });
      }
      const child = /Started subagent:\s*(\{[\s\S]*?\})/.exec(
        row.content ?? "",
      );
      if (child) {
        const id = JSON.parse(child[1]).conversationId;
        if (nativeIdPattern.test(id ?? "")) children.push(id);
      }
    }
    // The summary index exposes children before their invoke_subagent result lands.
    if (index) {
      goalReadMetrics.indexQueries++;
      const db = new DatabaseSync(index, { readOnly: true });
      try {
        for (const row of db
          .prepare(
            "SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?",
          )
          .all(nativeId))
          if (nativeIdPattern.test(row.conversation_id))
            children.push(row.conversation_id);
      } finally {
        db.close();
      }
    }
    const result = {
      status: "ready",
      calls,
      cursor,
      latestInputStep,
      errors,
      children: [...new Set(children)],
    };
    evidenceCache.set(path, { version, result });
    if (evidenceCache.size > 256)
      evidenceCache.delete(evidenceCache.keys().next().value);
    return result;
  } catch (error) {
    return {
      status: "partial",
      calls,
      children,
      cursor,
      error: error.message,
    };
  }
}

export function goalHookBinding(owner, live, nativeId, read) {
  const runs = Object.entries(owner.goalRuns ?? {});
  const descendant = runs.findLast(([, r]) => r.bindings?.[nativeId]?.parent);
  const previous = !live && runs.findLast(([, r]) => r.bindings?.[nativeId]);
  const runId =
    live?.goalRunId ??
    descendant?.[0] ??
    owner.goal?.execution.runId ??
    previous?.[0];
  const run = owner.goalRuns?.[runId];
  if (!run) return {};
  if (live) return live.goalRunId === runId || descendant ? { runId, run } : {};
  const binding = run.bindings?.[nativeId];
  // After a paused/cleared goal settles, a new ordinary user prompt establishes
  // its own native input boundary. Its later daemon callbacks stay ordinary.
  if (
    !descendant &&
    binding?.end != null &&
    read(nativeId).latestInputStep > binding.end
  )
    return {};
  return { runId, run };
}

export function collectGoalEvidence(run, read = readGoalEvidence) {
  const bindings = { ...run.bindings },
    evidence = [];
  const queue = Object.keys(bindings),
    visited = new Set();
  while (queue.length) {
    const nativeId = queue.shift();
    if (visited.has(nativeId)) continue;
    visited.add(nativeId);
    const result = read(nativeId);
    evidence.push({ nativeId, ...result });
    for (const child of result.children ?? []) {
      if (
        run.excludedNativeIds?.includes(child) ||
        (bindings[nativeId].end != null && !bindings[child])
      )
        continue;
      bindings[child] ??= { start: -1, parent: nativeId };
      queue.push(child);
    }
  }
  return { bindings, evidence };
}

export function discoverGoalChild(run, nativeId, read) {
  if (!nativeIdPattern.test(nativeId ?? "")) return null;
  const evidence = collectGoalEvidence(run, read);
  const spawn = evidence.evidence.find((e) =>
    e.calls.some(
      (c) =>
        c.step > run.bindings[e.nativeId]?.start &&
        c.tools?.includes("invoke_subagent"),
    ),
  );
  return spawn
    ? { start: -1, parent: spawn.nativeId, awaitingFirstInvocation: true }
    : null;
}
