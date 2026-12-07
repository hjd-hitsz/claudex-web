export const agyGoalTools = [
  {
    name: "get_goal",
    description:
      "Read the current goal identity, revision, budget and execution facts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "update_goal",
    description:
      "Report completion or a blocking condition with evidence for the current goal revision. User actions own resuming and budget changes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        goalId: { type: "string" },
        revision: { type: "integer" },
        status: { type: "string", enum: ["complete", "blocked"] },
        evidence: { type: "string", minLength: 1, maxLength: 4000 },
      },
      required: ["goalId", "revision", "status", "evidence"],
    },
  },
];
