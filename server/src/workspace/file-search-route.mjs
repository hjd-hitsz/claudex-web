import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { createFileSearch } from "./file-search.mjs";
import { isLocalWorkspace } from "./service.mjs";

// 本机文件查询在 Web 端接收 Worker 回复，避免等待 Exchange 的同步账本工作。
export function createFileSearchRoute(readState) {
  const files = createFileSearch();
  return {
    request({ method, params = {} }) {
      if (method !== "fuzzyFileSearch") return;
      const state = readState().params;
      const { backendId } = resourceTarget(
        params.threadId,
        params.threadId != null
          ? "codex"
          : params.backendId || state.defaultBackendId,
      );
      const backend = state.backends.find(({ id }) => id === backendId);
      if (
        !backend?.enabled ||
        backend.installation?.installing ||
        !isLocalWorkspace(backend)
      )
        return;
      return files.search(params);
    },
    close: () => files.close(),
  };
}
