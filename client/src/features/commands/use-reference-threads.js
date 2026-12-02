import { SquarePen } from "lucide-react";
import { referenceThreads } from "../../domain/composer-references.js";
import { useEffect, useState } from "react";
import { rpc } from "../../store.js";

export function useReferenceThreads(ready, enabled, query, onError) {
  const [threads, setThreads] = useState([]);
  useEffect(() => {
    setThreads([]);
    if (!ready || !enabled) return;
    let current = true;
    const timer = setTimeout(() => {
      rpc("lan/conversations/directory", { query: query })
        .then(({ data }) => {
          if (current) setThreads(data);
        })
        .catch((error) => {
          if (current) onError(error.message);
        });
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [ready, enabled, query, onError]);

  return threads;
}

export function referenceSuggestions(threads, currentId, query, backends) {
  return referenceThreads(threads, currentId, query).map((thread) => ({
    id: "thread:" + thread.id,
    kind: "thread",
    label: thread.name || thread.title || thread.preview || thread.id,
    description:
      backends.find(({ id }) => id === thread.backendId)?.name ||
      {
        codex: "Codex",
        claude: "Claude Code",
        agy: "Antigravity",
      }[thread.backendId],
    icon: SquarePen,
    thread,
  }));
}
