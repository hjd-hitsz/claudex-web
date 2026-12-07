import { mergeUsageUpdate } from "../domain/account-usage.js";
export function createAccount({ get, set, rpc, transport }) {
  let accountRead;
  const sameScope = (request, connection, backendId, providerId, cwd) =>
    request?.connection === connection &&
    request.backendId === backendId &&
    (backendId === "agy" ||
      (request.providerId === providerId && request.cwd === cwd));
  let accountRevision = 0,
    accountRequest = null,
    usageRevision = 0,
    usageRequest = null;
  function refreshAccount({ invalidateIdentity = false, force = false } = {}) {
    if (!get().connected || get().backendId !== "agy") return Promise.resolve();
    const connection = transport.connection;
    const { backendId, providerId, cwd } = get();
    if (
      !invalidateIdentity &&
      sameScope(accountRequest, connection, backendId, providerId, cwd)
    )
      return accountRequest.promise;
    if (
      !invalidateIdentity &&
      !force &&
      get().account &&
      sameScope(accountRead, connection, backendId, providerId, cwd) &&
      Date.now() < accountRead.expires
    )
      return Promise.resolve();
    const revision = ++accountRevision;
    const request = { connection, backendId, providerId, cwd };
    const current = () =>
      transport.connection === connection &&
      get().connected &&
      revision === accountRevision &&
      get().backendId === backendId &&
      (backendId === "agy" ||
        (get().providerId === providerId && get().cwd === cwd));
    if (invalidateIdentity) {
      usageRevision++;
      usageRequest = null;
      set({ account: null, usage: null, usageLoading: false, usageError: "" });
    }
    set({ accountLoading: true });
    const pending = rpc(
      "account/read",
      {
        backendId,
        providerId,
        cwd,
        invalidateIdentity,
        refreshIdentity: force,
      },
      20000,
    )
      .then(({ account }) => {
        if (!current()) return;
        const previous = get().account;
        if (
          previous?.email &&
          (previous.email !== account?.email ||
            account?.status === "authRequired")
        ) {
          usageRevision++;
          usageRequest = null;
          set({ usage: null, usageLoading: false, usageError: "" });
        }
        accountRead = { ...request, expires: Date.now() + 55000 };
        set({ account });
      })
      .catch((error) => {
        if (current())
          set({
            account: {
              ...get().account,
              type: "agy",
              status: get().account?.email ? "stale" : "unavailable",
              error: error.message,
            },
          });
      })
      .finally(() => {
        if (accountRequest === request) {
          accountRequest = null;
          if (current()) set({ accountLoading: false });
        }
      });
    request.promise = pending;
    accountRequest = request;
    return pending;
  }
  function refreshUsage() {
    if (
      !get().connected ||
      (get().account &&
        get().account.type !== "chatgpt" &&
        get().account.usageSupported !== true)
    )
      return Promise.resolve();
    const connection = transport.connection;
    const { backendId, providerId, cwd } = get();
    if (sameScope(usageRequest, connection, backendId, providerId, cwd))
      return usageRequest.promise;
    const revision = usageRevision;
    const request = { connection, backendId, providerId, cwd };
    usageRequest = request;
    const current = () =>
      transport.connection === connection &&
      get().connected &&
      revision === usageRevision &&
      get().backendId === backendId &&
      (backendId === "agy" ||
        (get().providerId === providerId && get().cwd === cwd));
    set({ usageLoading: true });
    request.promise = rpc(
      "account/rateLimits/read",
      { backendId, providerId, cwd },
      20000,
    )
      .then((usage) => {
        if (current()) set({ usage, usageError: usage.error || "" });
      })
      .catch((error) => {
        if (current()) set({ usageError: error.message });
      })
      .finally(() => {
        if (usageRequest === request) {
          usageRequest = null;
          set({ usageLoading: false });
        }
      });
    return request.promise;
  }
  function handle({ method, params: p = {} }) {
    if (method === "account/rateLimits/updated" && p.rateLimits) {
      usageRevision++;
      set({
        usage: mergeUsageUpdate(get().usage, p.rateLimits),
        usageError: "",
      });
      return;
    }
    if (method === "account/updated" || method === "account/selectionChanged") {
      if (get().backendId === "agy") {
        refreshAccount({
          invalidateIdentity: method === "account/updated",
        }).then(refreshUsage);
        return;
      }
      const revision = ++accountRevision;
      usageRevision++;
      usageRequest = null;
      const connection = transport.connection;
      const { backendId, providerId, cwd } = get();
      set({ account: null, usage: null, usageLoading: false, usageError: "" });
      rpc("account/read", { refreshToken: false, backendId, providerId, cwd })
        .then((result) => {
          if (
            transport.connection !== connection ||
            !get().connected ||
            revision !== accountRevision ||
            get().backendId !== backendId ||
            get().providerId !== providerId ||
            get().cwd !== cwd
          )
            return;
          set({ account: result.account });
          return refreshUsage();
        })
        .catch(() => {});
      return;
    }
  }
  function reset() {
    accountRevision++;
    accountRead = null;
    accountRequest = null;
    usageRevision++;
    usageRequest = null;
  }
  return {
    refreshAccount,
    refreshUsage,
    handle,
    reset,
    get revision() {
      return accountRevision;
    },
  };
}
