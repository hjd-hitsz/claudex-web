import {
  terminalWorkspace,
  workspaceTerminalIds,
} from "../../../shared/terminal-workspace.mjs";
import { saved, persist } from "../infrastructure/storage.js";
import { readNewDraft } from "../infrastructure/backend-storage.js";
import { isCompacting } from "../domain/compaction.js";
import { canUseNativeDelegation } from "../domain/delegation.js";
import { sortThreads } from "../domain/thread-order.js";
import {
  backendEnabled,
  visibleBackendThreads,
} from "../domain/backend-visibility.js";
export function createAppState() {
  const goalModes = saved("cx-goal-modes", {});
  const modes = saved("cx-thread-modes", {});
  const terminalVisibility = new Map();
  let state = {
    auth: null,
    authError: "",
    p2pStage: "opening",
    connected: false,
    backends: [],
    backendId: saved("cx-backend", "codex"),
    providers: [],
    nativeCommands: [],
    nativeAgents: [],
    providerId: "",
    booting: true,
    serverVersion: null,
    threads: [],
    threadListErrors: [],
    threadListLoading: false,
    archived: false,
    search: "",
    current: null,
    goals: {},
    goalErrors: {},
    goalBusy: {},
    goalMode: false,
    delegationMode: false,
    nativeDelegation: false,
    items: [],
    turns: {},
    turnTimings: {},
    active: {},
    conversationActivity: {},
    executionStatuses: {},
    messageEditRequest: null,
    unreadCompletions: {},
    compactions: saved("cx-compactions", {}),
    questions: [],
    models: [],
    model: "",
    effort: "",
    serviceTier: undefined,
    mode: "default",
    cwd: saved("cx-cwd", ""),
    defaultCwd: "",
    projectless: saved("cx-projectless", false),
    projectlessCwd: null,
    projectlessRoot: "",
    projectlessRoots: [],
    projects: saved("cx-projects", []),
    projectOrder: null,
    projectlessDirectories: {},
    pins: saved("cx-pins", []),
    theme: "system",
    draft: readNewDraft(),
    attachments: [],
    skills: [],
    account: null,
    accountLoading: false,
    usage: null,
    usageLoading: false,
    usageError: "",
    tokenUsage: {},
    compactCounts: {},
    diffs: {},
    turnDiffs: {},
    undoneFiles: saved("cx-undone-files", {}),
    plans: {},
    busy: false,
    loading: false,
    threadAccess: null,
    error: "",
    notice: "",
    translation: { enabled: false, state: "disabled", error: "" },
    notifications: {
      supported: false,
      enabled: saved("cx-completion-notifications", true) === true,
      permission: "unsupported",
      error: "",
    },
    panel: null,
    panelFile: null,
    panelAgent: null,
    panelBackgroundTask: null,
    contextOpen: false,
    terminalOpen: false,
    terminals: {},
    sidebar: false,
    modal: null,
  };

  let { draft: initialDraft, ...sharedState } = state;
  let streamFrame = null;
  const sharedListeners = new Set();
  const draftListeners = new Set();
  const subscribe = (listeners, listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  function set(patch) {
    if (
      patch.cwd !== undefined &&
      terminalWorkspace(patch.cwd) !== terminalWorkspace(state.cwd)
    ) {
      terminalVisibility.set(terminalWorkspace(state.cwd), state.terminalOpen);
      if (patch.terminalOpen === undefined)
        patch = {
          ...patch,
          terminalOpen: Boolean(
            terminalVisibility.get(terminalWorkspace(patch.cwd)) &&
            workspaceTerminalIds(patch.terminals ?? state.terminals, patch.cwd)
              .length,
          ),
        };
    }
    const backends = patch.backends ?? state.backends;
    if (patch.backends || patch.threads)
      patch = {
        ...patch,
        threads: visibleBackendThreads(
          patch.threads ?? state.threads,
          backends,
        ),
      };
    if (patch.active || patch.threads)
      patch = {
        ...patch,
        threads: sortThreads(
          patch.threads ?? state.threads,
          patch.active ?? state.active,
        ),
      };
    if (patch.backends || patch.modelChoices)
      patch = {
        ...patch,
        modelChoices: (patch.modelChoices ?? state.modelChoices ?? []).filter(
          (choice) => backendEnabled(backends, choice.backendId),
        ),
      };
    const previousThreadId = state.current?.id;
    if (
      Object.hasOwn(patch, "current") &&
      patch.current?.id !== previousThreadId
    ) {
      const id = patch.current?.id;
      patch = {
        ...patch,
        mode: patch.mode ?? modes[id] ?? "default",
        delegationMode:
          patch.delegationMode ?? patch.current?.delegationMode === true,
        goalMode:
          patch.goalMode ??
          goalModes[id || "new-" + state.backendId] ??
          (!previousThreadId && id ? state.goalMode : false),
      };
    }
    if (
      (patch.delegationMode ?? state.delegationMode) &&
      (patch.backendId ||
        patch.backends ||
        patch.delegationSettings ||
        patch.delegationSettingsStatus !== undefined ||
        patch.nativeDelegation !== undefined) &&
      !(Object.hasOwn(patch, "current") ? patch.current : state.current) &&
      (patch.delegationSettingsStatus ?? state.delegationSettingsStatus) !==
        "syncing" &&
      !canUseNativeDelegation({ ...state, ...patch })
    )
      patch = { ...patch, delegationMode: false };
    if (Object.hasOwn(patch, "mode")) {
      const id = Object.hasOwn(patch, "current")
        ? patch.current?.id
        : previousThreadId;
      if (id) {
        modes[id] = patch.mode;
        persist("cx-thread-modes", modes);
      }
    }
    if (
      Object.hasOwn(patch, "current") &&
      patch.current?.id !== previousThreadId &&
      state.compactions[previousThreadId]?.status === "completed"
    ) {
      const compactions = { ...(patch.compactions ?? state.compactions) };
      delete compactions[previousThreadId];
      patch = { ...patch, compactions };
    }
    if (Object.hasOwn(patch, "goalMode")) {
      const id =
        (Object.hasOwn(patch, "current")
          ? patch.current?.id
          : state.current?.id) || "new-" + state.backendId;
      goalModes[id] = patch.goalMode;
      persist("cx-goal-modes", goalModes);
    }
    if (patch.active) {
      const unreadCompletions = {
        ...(patch.unreadCompletions ?? state.unreadCompletions),
      };
      for (const [id, turnId] of Object.entries(patch.active))
        if (
          !turnId.startsWith("native-sync:") &&
          turnId !== unreadCompletions[id]
        )
          delete unreadCompletions[id];
      patch = { ...patch, unreadCompletions };
    }
    if (patch.contextOpen === false)
      patch = {
        ...patch,
        panel: null,
        panelAgent: null,
        panelBackgroundTask: null,
      };
    else if (patch.panel && patch.contextOpen === undefined)
      patch = { ...patch, contextOpen: true };
    if (patch.cwd) persist("cx-cwd", patch.cwd);
    if (patch.projectless !== undefined)
      persist("cx-projectless", patch.projectless);
    if (patch.compactions)
      persist(
        "cx-compactions",
        Object.fromEntries(
          Object.entries(patch.compactions).filter(([, entry]) =>
            isCompacting(entry),
          ),
        ),
      );
    const previousDraft = state.draft;
    state = { ...state, ...patch };
    // 输入草稿单独订阅，避免每次输入重新渲染历史、侧栏与文件面板。
    const { draft, ...sharedPatch } = patch;
    const sharedChanged = Object.keys(sharedPatch).some(
      (key) => !Object.is(sharedState[key], sharedPatch[key]),
    );
    if (sharedChanged) {
      if (streamFrame !== null) {
        globalThis.cancelAnimationFrame(streamFrame);
        streamFrame = null;
      }
      sharedState = { ...sharedState, ...sharedPatch, items: state.items };
      for (const fn of sharedListeners) fn();
    }
    if (!Object.is(previousDraft, state.draft))
      for (const fn of draftListeners) fn();
  }
  function setStreamingItems(items) {
    // History and incoming deltas read the latest items immediately. The view
    // receives one snapshot per frame while the transport is streaming.
    state = { ...state, items };
    if (streamFrame !== null) return;
    if (typeof globalThis.requestAnimationFrame !== "function") {
      set({ items });
      return;
    }
    streamFrame = globalThis.requestAnimationFrame(() => {
      streamFrame = null;
      set({ items: state.items });
    });
  }
  return {
    get: () => state,
    set,
    setStreamingItems,
    setThreadMode(id, mode) {
      if (state.current?.id === id) set({ mode });
      else {
        modes[id] = mode;
        persist("cx-thread-modes", modes);
      }
    },
    sharedSnapshot: () => sharedState,
    draftSnapshot: () => state.draft,
    subscribe: (listener) => subscribe(sharedListeners, listener),
    subscribeDraft: (listener) => subscribe(draftListeners, listener),
  };
}
