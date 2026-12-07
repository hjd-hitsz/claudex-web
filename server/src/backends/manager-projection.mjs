import { mapResult, mapNotification } from "./identity-mapping.mjs";
import { createDelegatedThreadIndex } from "./delegation/delegated-threads.mjs";

export function publicBackendState(
  { backend, adapter, error, historyIdentity },
  { cli, background, installationJobs, installationErrors },
) {
  return {
    historyIdentity,
    ...backend,
    ...(backend.type === "claude" && {
      runtime: adapter?.runtime,
    }),
    ...(backend.type === "codex" && {
      backgroundTerminalAvailable: background.available,
    }),
    installation: {
      ...cli.state(backend.id),
      installing: installationJobs.has(backend.id),
      installError:
        installationErrors.get(backend.id) ||
        cli.state(backend.id).installError,
    },
    ready: Boolean(adapter?.ready),
    connectionStatus: error
      ? "failed"
      : adapter?.state().params.connectionStatus,
    capabilities: adapter?.capabilities || {},
    error: error || adapter?.state().params.error || null,
  };
}

export function createBackendProjection({
  config,
  tokenUsage,
  folders,
  modeRequests,
  conversations,
}) {
  const hideDelegatedThreads = createDelegatedThreadIndex(
    config.configDir,
    config.exchangeLedgerPath,
  );
  async function projectResult(
    entry,
    result,
    method,
    usageRevision,
    forkUsage,
    selectedMode,
    threadId,
  ) {
    const projected = await tokenUsage.result(
      folders.result(
        mapResult(
          await modeRequests.project(
            entry.backend,
            method,
            result,
            selectedMode,
          ),
          entry.backend.id,
          method,
        ),
        method,
      ),
      method,
      usageRevision,
      forkUsage,
      entry.adapter.readTokenUsage,
    );
    if (method === "thread/list")
      return entry.backend.id !== "agy"
        ? hideDelegatedThreads(projected)
        : projected;
    return (
      conversations?.projectSources(
        projected,
        entry.backend,
        threadId ?? projected.thread?.id,
      ) ?? projected
    );
  }

  function projectNotification(message, backend) {
    const notification = mapNotification(message, backend.id);
    notification.params =
      conversations?.projectSources(
        notification.params,
        backend,
        notification.params?.threadId,
        notification.params?.turnId,
      ) ?? notification.params;
    tokenUsage.observe(notification);
    return notification;
  }
  return { projectResult, projectNotification };
}
