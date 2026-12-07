import { terminalSelectionKey } from "../../../shared/terminal-workspace.mjs";
import { readNewDraft } from "../infrastructure/backend-storage.js";
import { resourceTarget } from "../../../shared/backend-identity.mjs";
import { isCompacting, mergeCompactions } from "../domain/compaction.js";
import { persist } from "../infrastructure/storage.js";
const enabledBackendKey = (backends) =>
  (backends || [])
    .filter((backend) => backend.enabled)
    .map((backend) => backend.id)
    .sort()
    .join(",");
export function createConnection({
  get,
  set,
  rpc,
  transport,
  models,
  records,
  navigation,
  catalog,
  messages,
  account,
  compaction,
  events,
  emit,
  report,
  loadSkills,
  activateBackend = async () => {},
  getSession,
}) {
  let restoringReload =
    globalThis.performance?.getEntriesByType?.("navigation")[0]?.type ===
    "reload";
  let bootRevision = 0,
    initialized = false,
    projectModelsSupported = false,
    compactionTracking = false;
  function onNotification(m) {
    if (m.method === "lan/updates/state") {
      set({ deployment: m.params });
      return;
    }
    if (
      (m.method.startsWith("account/") ||
        m.method === "lan/projectModels/updated") &&
      get().backends.length &&
      (m.backendId || "codex") !== get().backendId
    )
      return;
    if (
      m.method.startsWith("account/") &&
      m.params?.providerId !== undefined &&
      m.params.providerId !== get().providerId
    )
      return;
    if (m.method === "lan/projectModels/updated") {
      models.mergeProjectModels(m.params.projects);
      return;
    }
    if (m.method === "lan/state") {
      projectModelsSupported = m.params.projectModels === true;
      const was = get().connected;
      const previousBackends = get().backends;
      const previousBackendId = get().backendId;
      const nextBackends = m.params.backends;
      const selectedDisabled =
        Boolean(previousBackendId) &&
        Boolean(nextBackends) &&
        !nextBackends.some(
          (backend) => backend.id === previousBackendId && backend.enabled,
        );
      const backendsChanged =
        previousBackends.length > 0 &&
        Boolean(nextBackends) &&
        enabledBackendKey(previousBackends) !== enabledBackendKey(nextBackends);
      const backendRecovered = nextBackends?.some(
        (backend) =>
          backend.enabled &&
          backend.ready &&
          (get().threadListLoading ||
            get().threadListErrors?.some(
              (error) => error.backendId === backend.id,
            )) &&
          previousBackends.some(
            (before) =>
              before.id === backend.id && before.enabled && !before.ready,
          ),
      );
      const selectedWasReady = get().backends.find(
        (backend) => backend.id === get().backendId,
      )?.ready;
      const selectedNowReady = m.params.backends?.find(
        (backend) => backend.id === get().backendId,
      )?.ready;
      const ready = m.params.bridgeReady ?? m.params.ready;
      if (!m.params.ready || !was || selectedNowReady === false) {
        account.reset();
      }
      compactionTracking = Object.hasOwn(m.params, "compactions");
      const undoneFiles = { ...get().undoneFiles };
      for (const file of m.params.undoneFiles || [])
        undoneFiles[JSON.stringify([file.threadId, file.turnId, file.path])] =
          true;
      persist("cx-undone-files", undoneFiles);
      for (const request of get().questions)
        if (
          !m.params.questions.some(
            (next) => String(next.id) === String(request.id),
          )
        )
          messages.recordInputRequest(request);
      set({
        undoneFiles,
        ...(!get().cwd && m.params.defaultCwd
          ? { cwd: m.params.defaultCwd }
          : {}),
        defaultCwd: m.params.defaultCwd,
        projectlessRoot: m.params.projectlessRoot || "",
        projectlessRoots:
          m.params.projectlessRoots ||
          [m.params.projectlessRoot].filter(Boolean),
        connected: ready,
        nativeDelegation: m.params.nativeDelegation === true,
        ...(m.params.delegationSettings && {
          delegationSettings: m.params.delegationSettings,
        }),
        delegationSettingsStatus:
          m.params.delegationSettings || get().delegationSettings
            ? "ready"
            : m.params.delegationSettingsStatus || "unavailable",
        deployment: m.params.deployment || null,
        ...(m.params.backends && {
          backends: m.params.backends,
          backendId: m.params.backends.some(
            (b) => b.id === get().backendId && b.enabled,
          )
            ? get().backendId
            : m.params.defaultBackendId,
          ...(selectedDisabled && {
            model: "",
            effort: "",
            serviceTier: null,
          }),
        }),
        ...(!m.params.ready && { usageLoading: false }),
        serverVersion: m.params.version || null,
        active: m.params.activeTurns,
        executionStatuses: m.params.executionStatuses || {},
        compactions: mergeCompactions(get().compactions, m.params.compactions),
        questions: m.params.questions,
        terminals: m.params.terminals || {},
      });
      const terminalId =
        localStorage.getItem(terminalSelectionKey(get().cwd)) ||
        localStorage.getItem("cx-terminal");
      if (m.params.terminals?.[terminalId]?.running === false)
        events.closeTerminal(terminalId);
      emit(m);
      if (backendsChanged) {
        const targetId = get().threadAccess?.threadId || get().current?.id;
        const currentBackendId = targetId
          ? resourceTarget(targetId).backendId
          : null;
        if (
          currentBackendId &&
          !nextBackends.some(
            (backend) => backend.id === currentBackendId && backend.enabled,
          )
        )
          navigation.newChat(undefined, { applyModelSelection: false });
        if (selectedDisabled) activateBackend(get().backendId).catch(report);
      }
      if (m.params.ready)
        for (const [threadId, entry] of Object.entries(get().compactions))
          if (isCompacting(entry))
            compaction.refreshCompaction(threadId).catch(() => {});
      if (
        ready &&
        (!was || (selectedWasReady === false && selectedNowReady === true))
      )
        boot();
      else if (backendsChanged || (ready && backendRecovered))
        catalog.loadThreads().catch(() => {});
      return;
    }
    events.handle(m);
    emit(m);
  }
  function onRequest(m) {
    set({
      questions: [
        ...get().questions.filter((q) => String(q.id) !== String(m.id)),
        m,
      ],
    });
  }
  function onResponse(p, m, error) {
    if (error) {
      const archived = /^(?:session|thread)\s+(\S+)\s+is archived\b/i.exec(
        error.message,
      );
      if (p.threadId && archived?.[1] === p.threadId) {
        error.archivedThreadId = p.threadId;
        if (
          p.opening === navigation.opening ||
          (get().threadAccess?.threadId || get().current?.id) !== p.threadId
        )
          catalog.syncArchivedThread(p.threadId);
      }
    } else {
      if (p.method === "thread/turns/list" && m.result?.data)
        records.recordTurnTimings(p.threadId, m.result.data);
    }
  }
  function onClose(event, connection) {
    models.disconnect();
    bootRevision++;
    account.reset();
    set({
      connected: false,
      conversationActivity: {},
      usageLoading: false,
      compactions: Object.fromEntries(
        Object.entries(get().compactions).map(([id, entry]) => [
          id,
          isCompacting(entry)
            ? {
                ...entry,
                status: "reconnecting",
                error: "连接中断，重连后将核对整理结果。",
              }
            : entry,
        ]),
      ),
    });
    if (event?.code === 4401) {
      getSession().applySession({ authenticated: false });
      return;
    }
    const reconnect = async () => {
      if (
        transport.connection === connection &&
        !get().connected &&
        get().auth?.authenticated
      ) {
        await getSession().checkSession();
        if (transport.connection === connection && get().auth?.authenticated)
          setTimeout(reconnect, 1500);
      }
    };
    setTimeout(reconnect, 1500);
  }
  async function boot() {
    const revision = ++bootRevision;
    const accountEpoch = account.revision;
    const backendId = get().backendId;
    const epoch = navigation.opening;
    const id =
      get().threadAccess?.threadId ||
      get().current?.id ||
      localStorage.getItem("cx-current");
    const current = () => revision === bootRevision && get().connected;
    try {
      let metadata;
      if (get().backends.length) {
        if (!id || get().current?.id === id)
          metadata = activateBackend(backendId).catch((error) => {
            if (current() && epoch === navigation.opening) report(error);
          });
        set({ booting: false });
      } else {
        const [modelList, accountResult, config] = await Promise.all([
          rpc("model/list"),
          rpc("account/read", { refreshToken: false }),
          rpc("config/read", { includeLayers: false }),
          projectModelsSupported
            ? models.syncProjectModels().catch(report)
            : Promise.resolve(),
        ]);
        if (!current()) return;
        if (backendId === get().backendId && epoch === navigation.opening) {
          const cfg = config.config || {};
          models.configure({
            model:
              cfg.model || modelList.data.find((m) => m.isDefault)?.model || "",
            effort: cfg.model_reasoning_effort || "",
          });
          set({
            models: modelList.data,
            ...(accountEpoch === account.revision && {
              account: accountResult.account,
            }),
            ...(!get().current &&
              models.projectModelSelection(
                get().cwd,
                get().projectless,
                {
                  model: get().model || models.defaults.model,
                  effort: get().effort || models.defaults.effort,
                },
                modelList.data,
              )),
            serviceTier:
              get().serviceTier === undefined
                ? (cfg.service_tier ?? null)
                : get().serviceTier,
            booting: false,
          });
        } else set({ booting: false });
      }
      const listing = catalog.loadThreads().catch((error) => {
        if (current() && epoch === navigation.opening) report(error);
      });
      if (!current()) return;
      // 初始化只恢复启动时的选择，保留期间新建、发送和切换的对话。
      if (epoch === navigation.opening && !get().busy) {
        if (
          id &&
          get().current?.id === id &&
          !get().loading &&
          get().threadAccess?.status !== "loadError"
        )
          await Promise.all([
            navigation.loadHistory(epoch),
            navigation.refreshThreadAccess({ background: true }),
          ]);
        else if (id) {
          await navigation.openThread(id, {
            refreshMetadata: !metadata,
            forceHistory: restoringReload,
          });
          if (get().threadAccess?.status !== "loadError")
            restoringReload = false;
        } else if (!get().current) {
          await metadata;
          if (!current() || epoch !== navigation.opening || get().busy) return;
          set({ draft: readNewDraft() });
        }
      }
      if (!current()) return;
      if (!initialized) {
        initialized = true;
        loadSkills().catch(() => {});
      }
      await Promise.all([listing, metadata]);
    } catch (e) {
      if (!current()) return;
      set({ booting: false });
      if (epoch === navigation.opening) report(e);
    }
  }
  function reset() {
    bootRevision++;
    account.reset();
    models.disconnect();
  }

  return {
    onNotification,
    onRequest,
    onResponse,
    onClose,
    reset,
    get revision() {
      return bootRevision;
    },
    hasTracking: () => compactionTracking,
  };
}
