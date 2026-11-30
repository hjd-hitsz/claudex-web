import { CodexRpcError, type createUpstream } from "./upstream.mjs";
import type { createCodexBackgroundActivity } from "./background-activity.mjs";

type Call = ReturnType<typeof createUpstream>["call"];
type Thread = {
  id: string;
  parentThreadId?: string;
  agentNickname?: string;
  name?: string;
  source?: { subAgent?: { thread_spawn?: { agent_path?: string } } };
};

export function backgroundTaskScope(
  call: Call,
  activity: ReturnType<typeof createCodexBackgroundActivity>,
) {
  const readOnly = { trackThread: false };
  const ancestry = (root: string) => {
    const threads = new Map<string, Promise<Thread | null>>();
    function read(threadId: string) {
      let pending = threads.get(threadId);
      if (!pending) {
        pending = call(
          "thread/read",
          { threadId, includeTurns: false },
          readOnly,
        )
          .then((result) => (result as { thread: Thread }).thread)
          .catch((error) => {
            // A terminal can disappear with its thread between the two snapshots.
            if (error instanceof CodexRpcError && error.code === -32600)
              return null;
            throw error;
          });
        threads.set(threadId, pending);
      }
      return pending;
    }

    return async (id: string) => {
      const owner = await read(id);
      const visited = new Set([id]);
      let parent = owner?.parentThreadId;
      while (parent && !visited.has(parent)) {
        if (parent === root) return owner;
        visited.add(parent);
        parent = (await read(parent))?.parentThreadId;
      }
      return null;
    };
  };

  return {
    async descendants(threadId: string) {
      const { running, complete } = await activity();
      const find = ancestry(threadId);
      const threads = await Promise.allSettled(
        [...running].filter((id) => id !== threadId).map(find),
      );
      return {
        threads: threads.flatMap((result) =>
          result.status === "fulfilled" && result.value
            ? [
                {
                  id: result.value.id,
                  label:
                    result.value.name ||
                    result.value.source?.subAgent?.thread_spawn?.agent_path
                      ?.split("/")
                      .at(-1) ||
                    result.value.agentNickname,
                },
              ]
            : [],
        ),
        complete:
          complete && threads.every(({ status }) => status === "fulfilled"),
      };
    },
    async verify(root: string, id: string) {
      if (!(await ancestry(root)(id)))
        throw new Error("后台终端与所属对话不匹配");
    },
  };
}
