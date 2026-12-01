import { readPromptSections } from "../../prompts.mjs";

const execution = readPromptSections("backends/claude/execution.md");

export function claudeSessionOptions(session, review) {
  const id = session.nativeSessionId || session.id;
  return {
    ...(session.initialized
      ? { resume: id }
      : {
          sessionId: id,
          title: session.nameSource === "manual" ? session.name : undefined,
        }),
    planModeInstructions: execution(review ? "reviewMode" : "planMode"),
  };
}

export function claudeQuerySettings(settings) {
  return {
    ...settings,
    attribution: { commit: "", pr: "", sessionUrl: false },
    includeGitInstructions: false,
  };
}
