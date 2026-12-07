import { randomUUID } from "node:crypto";
import { readPromptSections, renderPrompt } from "../../../prompts.mjs";

const prompts = readPromptSections("secretary/compaction.md");

export function compactedContext(checkpoint) {
  return {
    type: "text",
    text: renderPrompt(prompts("continue"), { summary: checkpoint.summary }),
  };
}

export function createAgySessionCompaction({ prompt, compactions }) {
  return function compact(session) {
    const completion = prompt(
      session,
      { id: randomUUID(), items: [] },
      { compaction: true, nativeCommand: "compact" },
      [{ type: "text", text: "/compact" }],
    );
    return { compaction: compactions.entries.get(session.id), completion };
  };
}
