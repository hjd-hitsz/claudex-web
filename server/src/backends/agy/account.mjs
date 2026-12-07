import { agyAuthenticationFailure } from "./account-auth.mjs";
import { watch } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node-pty";
import { networkProxyEnvironment } from "../network-proxy.mjs";
import { createAgySnapshot } from "./account-snapshot.mjs";
import { createAgyQuota, runAgyUsage } from "./quota.mjs";

const statusline = fileURLToPath(
  new URL("./account-statusline.mjs", import.meta.url),
);
const quote = (path) => "'" + path.replaceAll("'", "'\"'\"'") + "'";
const account = (status, fields = {}) => ({
  type: "agy",
  identitySource: "native-statusline",
  status,
  observedAt: new Date().toISOString(),
  usageSupported: true,
  ...fields,
});

export function projectAgyAccount({ email, agentState }) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+$/.test(email)
    ? account("ready", { email })
    : account(
        agentState === "authenticating" || agentState === "initializing"
          ? "loading"
          : "unavailable",
      );
}

export { agyAuthenticationFailure } from "./account-auth.mjs";

export async function collectAgyAccount(
  backend,
  signal,
  readAuthentication = runAgyUsage,
) {
  const directory = await mkdtemp(join(backend.stateDir, "account-"));
  const output = join(directory, "status.json");
  const auth = new AbortController();
  let authRead;
  let exited = Promise.resolve();
  try {
    return await new Promise((resolve, reject) => {
      let child;
      let finished = false;
      let latest;
      let authDone = false;
      let ptyDone = false;
      const watcher = watch(directory, (_type, name) => {
        if (name !== "status.json" || finished) return;
        readFile(output, "utf8")
          .then((text) => {
            if (finished) return;
            latest = projectAgyAccount(JSON.parse(text));
            if (latest.status === "ready" && authDone) finish(null, latest);
          })
          .catch((error) => {
            if (error.code !== "ENOENT") finish(error);
          });
      });
      const timer = setTimeout(
        () =>
          finish(
            Object.assign(new Error("agy 账号读取超时"), {
              loading: latest?.status === "loading",
            }),
          ),
        12000,
      );
      function finish(error, result) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        watcher.close();
        signal.removeEventListener("abort", abort);
        auth.abort();
        child?.kill("SIGKILL");
        if (error) reject(error);
        else resolve(result);
      }
      const abort = () => finish(new Error("agy 账号读取已取消"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) return abort();
      const settings = {
        toolPermission: "strict",
        statusLine: {
          enabled: true,
          type: "command",
          command: [process.execPath, statusline, output].map(quote).join(" "),
        },
      };
      try {
        child = spawn(
          backend.executable,
          ["--settings", JSON.stringify(settings)],
          {
            cwd: join(backend.stateDir, "launch"),
            name: "xterm-256color",
            cols: 100,
            rows: 26,
            env: { ...process.env, ...networkProxyEnvironment(backend.proxy) },
          },
        );
        child.onData(() => {});
        exited = new Promise((resolve) =>
          child.onExit(() => {
            resolve();
            ptyDone = true;
            if (authDone)
              finish(
                null,
                latest ||
                  account("unavailable", {
                    error: "原生账号进程已退出，未返回有效身份",
                  }),
              );
          }),
        );
        authRead = readAuthentication(backend, auth.signal)
          .then((result) => {
            if (result.authentication)
              finish(
                null,
                account(result.authentication.status, result.authentication),
              );
          })
          .catch((error) => {
            const result = agyAuthenticationFailure(error);
            if (result) finish(null, account(result.status, result));
          })
          .then(() => {
            authDone = true;
            if (latest?.status === "ready" || ptyDone)
              finish(
                null,
                latest ||
                  account("unavailable", {
                    error: "原生账号进程已退出，未返回有效身份",
                  }),
              );
          });
      } catch (error) {
        finish(error);
      }
    });
  } finally {
    auth.abort();
    await authRead;
    await exited;
    await rm(directory, { recursive: true, force: true });
  }
}

export function createAgyAccount(
  getBackend,
  { collect = collectAgyAccount, now } = {},
) {
  const snapshot = createAgySnapshot({
    getBackend,
    collect,
    now,
    retain(result, previous) {
      if (
        previous?.email &&
        !result.email &&
        ["unavailable", "loading"].includes(result.status) &&
        !result.authMode
      )
        return {
          ...previous,
          status: "stale",
          error: result.error || "原生账号读取未返回有效身份，请刷新重试",
        };
      return result;
    },
    failure(error, previous) {
      return previous?.email
        ? { ...previous, status: "stale", error: error.message }
        : account(error.loading ? "loading" : "unavailable", {
            error: error.message,
          });
    },
  });
  return {
    ...snapshot,
    async read(options) {
      return { account: await snapshot.read(options) };
    },
  };
}

export function createAgyAccountService(
  getBackend,
  { collect = collectAgyAccount, execute, now } = {},
) {
  const quota = createAgyQuota(getBackend, { execute, now });
  const identity = createAgyAccount(getBackend, {
    now,
    collect: (backend, signal) =>
      collect(backend, signal, () => quota.read({ force: true })),
  });
  let email;
  return {
    quota,
    async read(params) {
      if (params.invalidateIdentity) {
        identity.invalidate();
        quota.invalidate();
        email = undefined;
      }
      const result = await identity.read({
        force: params.refreshIdentity === true,
      });
      const value = result.account;
      if (value.status === "ready") {
        if (email !== undefined && email !== value.email) quota.invalidate();
        email = value.email;
      } else if (
        value.status === "authRequired" ||
        value.authMode === "apiKey"
      ) {
        email = undefined;
      }
      return result;
    },
    close() {
      identity.close();
      quota.close();
    },
  };
}
