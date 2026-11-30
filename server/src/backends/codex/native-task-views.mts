import { CodexRpcError, type createUpstream } from "./upstream.mjs";
import { readRolloutTrace } from "./rollout-tools.mjs";

type Call = ReturnType<typeof createUpstream>["call"];
type Terminal = { itemId: string; processId: string; command: string };
type Command = {
  id: string;
  type: string;
  command: string;
  status: string;
  aggregatedOutput?: string;
  exitCode?: number;
};

export const nativeTaskPrefix = "native:";

export function nativeTaskViews(call: Call, local: boolean) {
  const readOnly = { trackThread: false };

  async function list(threadId: string) {
    const tasks: Terminal[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = (await call(
          "thread/backgroundTerminals/list",
          { threadId, cursor },
          readOnly,
        )) as { data: Terminal[]; nextCursor?: string };
        tasks.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      // Codex removes the terminal list when the native thread unloads.
      if (!(error instanceof CodexRpcError && error.code === -32600))
        throw error;
    }
    return tasks;
  }

  async function preview(threadId: string, terminal: Terminal) {
    if (!local) return "";
    const { thread } = (await call(
      "thread/read",
      { threadId, includeTurns: false },
      readOnly,
    )) as { thread: { id: string; path?: string } };
    const traces = await readRolloutTrace(thread, null, terminal.itemId, {
      callsOnly: true,
    });
    for (const trace of [...traces.values()].reverse()) {
      const result = trace.calls
        .get(terminal.itemId)
        ?.outputs?.findLast(
          ({ payload }: { payload: { output: unknown } }) =>
            typeof payload.output === "string" &&
            payload.output
              .split("\n")
              .includes(
                "Process running with session ID " + terminal.processId,
              ),
        )?.payload.output;
      if (typeof result !== "string") continue;
      const start = result.indexOf("\nOutput:\n");
      if (start >= 0)
        return result.slice(start + "\nOutput:\n".length).slice(-8192);
    }
    return "";
  }

  return {
    list,
    async read(threadId: string, itemId: string) {
      const terminal = (await list(threadId)).find(
        (item) => item.itemId === itemId,
      );
      let cursor: string | undefined;
      let command: Command | undefined;
      do {
        const page = (await call(
          "thread/items/list",
          { threadId, cursor, sortDirection: "desc", limit: 100 },
          readOnly,
        )) as { data: { item: Command }[]; nextCursor?: string };
        command = page.data
          .map(({ item }) => item)
          .find(({ type, id }) => type === "commandExecution" && id === itemId);
        cursor = page.nextCursor;
      } while (cursor && !command);
      if (!terminal && !command) throw new Error("该对话中没有此后台任务");
      return {
        id: nativeTaskPrefix + itemId,
        title: terminal?.command ?? command?.command,
        status: terminal
          ? "running"
          : command?.status === "inProgress"
            ? "interrupted"
            : command?.status,
        output:
          command?.aggregatedOutput ||
          (terminal ? await preview(threadId, terminal) : ""),
        exitCode: command?.exitCode,
      };
    },
    async stop(threadId: string, itemId: string) {
      const terminal = (await list(threadId)).find(
        (item) => item.itemId === itemId,
      );
      if (terminal)
        await call("thread/backgroundTerminals/terminate", {
          threadId,
          processId: terminal.processId,
        });
      return {};
    },
  };
}
