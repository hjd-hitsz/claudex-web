import { createCodexAdapter } from "./codex/adapter.mjs";
import { createClaudeWorkerAdapter } from "./claude/worker-client.mjs";
import { createAgyWorkerAdapter } from "./agy/worker-client.mjs";

export const adapterFactories = {
  agy: createAgyWorkerAdapter,
  codex: createCodexAdapter,
  claude: createClaudeWorkerAdapter,
};
