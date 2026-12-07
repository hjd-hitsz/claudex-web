import { WorkerUpdate } from "./worker-update.jsx";
import { cliUpdateAvailable } from "../../domain/cli-installation.js";
import React, { useEffect, useRef, useState } from "react";
import { useStore, saveBackend, rpc } from "../../store.js";
import { BackendBadge } from "../backends/backend-badge.jsx";
import { BackendModelSettings } from "./backend-model-settings.jsx";
import { ProxySettings } from "./proxy-settings.jsx";
import { SubagentModelSettings } from "./subagent-model-settings.jsx";

export function BackendSettings({ visible = true }) {
  const s = useStore();
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [selected, setSelected] = useState(s.backendId);
  const active = s.backends.some(({ id }) => id === selected)
    ? selected
    : s.backends[0]?.id;
  const previousInstallations = useRef(new Map());
  const installationAttempts = useRef(new Set());
  useEffect(() => {
    for (const backend of s.backends) {
      const cli = backend.installation || {};
      const previous = previousInstallations.current.get(backend.id);
      if (
        previous &&
        !cli.installing &&
        cli.installError &&
        (previous.installing ||
          previous.error !== cli.installError ||
          installationAttempts.current.has(backend.id))
      ) {
        setNotice({ id: backend.id, message: cli.installError });
      }
      if (!cli.installing) installationAttempts.current.delete(backend.id);
      previousInstallations.current.set(backend.id, {
        installing: cli.installing,
        error: cli.installError,
      });
    }
  }, [s.backends]);
  useEffect(() => {
    if (!error && !notice) return;
    const timer = setTimeout(() => {
      setError("");
      setNotice(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [error, notice]);
  async function action(run, installationId) {
    setBusy(true);
    setError("");
    setNotice(null);
    if (installationId) installationAttempts.current.add(installationId);
    try {
      await run();
    } catch (e) {
      installationAttempts.current.delete(installationId);
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="backend-settings"
      aria-labelledby="settings-backends-title"
    >
      <WorkerUpdate
        label="会话服务"
        update={s.deployment?.components?.exchange}
      />
      {s.backends.length > 1 && (
        <>
          <select
            className="backend-settings-compact-selector"
            aria-label="选择要配置的后端"
            value={active}
            onChange={(event) => setSelected(event.target.value)}
          >
            {s.backends.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <div
            className="backend-settings-selector"
            role="group"
            aria-label="选择要配置的后端"
          >
            {s.backends.map(({ id, name }) => (
              <button
                type="button"
                key={id}
                aria-pressed={active === id}
                onClick={() => setSelected(id)}
              >
                <BackendBadge backendId={id} />
                <span>{name}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {s.backends.map((backend) => {
        const cli = backend.installation || {};
        const update = s.deployment?.components?.[backend.id] || backend.update;
        const working = busy || cli.installing;
        const updateAvailable = cliUpdateAvailable(
          cli.currentVersion,
          cli.latestVersion,
        );
        const connected =
          cli.installed !== false && backend.enabled && backend.ready;
        const diagnostic = cli.installErrorDetails || cli.errorDetails;
        const connection =
          cli.installed === false
            ? "未安装"
            : !backend.enabled
              ? "已停用"
              : backend.ready
                ? "已连接"
                : update?.phase === "protected"
                  ? "执行已保护"
                  : update?.phase === "updating"
                    ? "更新中"
                    : "连接失败";
        return (
          <section
            className="backend-card"
            data-backend={backend.id}
            key={backend.id}
            hidden={active !== backend.id}
          >
            <div className="backend-heading">
              <div className="backend-identity">
                <BackendBadge backendId={backend.id} />
                <strong>{backend.name}</strong>
                {cli.currentVersion && (
                  <span
                    className="backend-version"
                    title={`当前版本 ${cli.currentVersion}`}
                  >
                    {cli.currentVersion}
                  </span>
                )}
                <span
                  className="backend-connection"
                  data-ready={connected}
                  role="status"
                  aria-label={connection}
                  title={connection}
                >
                  {connected ? null : connection}
                </span>
              </div>
              <div className="backend-actions">
                {backend.id !== "agy" && (
                  <button
                    data-update={updateAvailable}
                    data-current={cli.installed === true && !updateAvailable}
                    title={
                      cli.latestVersion
                        ? `最新版本 ${cli.latestVersion}`
                        : undefined
                    }
                    disabled={
                      working || (cli.installed !== false && !updateAvailable)
                    }
                    onClick={() =>
                      action(async () => {
                        await rpc("lan/backends/install", { id: backend.id });
                      }, backend.id)
                    }
                  >
                    {cli.installing
                      ? "正在安装…"
                      : cli.installed === false
                        ? "一键安装"
                        : updateAvailable
                          ? `更新至 ${cli.latestVersion}`
                          : cli.latestVersion && cli.currentVersion
                            ? "无需更新"
                            : "待检查"}
                  </button>
                )}
                <input
                  className="settings-switch"
                  type="checkbox"
                  aria-label={"启用 " + backend.name}
                  checked={backend.enabled}
                  disabled={working}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    action(() =>
                      saveBackend({
                        id: backend.id,
                        type: backend.type,
                        enabled,
                      }),
                    );
                  }}
                />
              </div>
            </div>
            {backend.enabled && <WorkerUpdate update={update} />}
            {notice?.id === backend.id &&
              notice.message === cli.installError && (
                <p className="inline-error" role="alert">
                  {notice.message}
                </p>
              )}
            {(cli.latestError || cli.error || backend.error) && (
              <p role="status">
                {cli.latestError || cli.error || backend.error}
              </p>
            )}
            {diagnostic && (
              <details className="cli-error-details">
                <summary>错误详情</summary>
                <pre>{diagnostic}</pre>
              </details>
            )}
            {backend.id === "agy" ? (
              <>
                <BackendModelSettings
                  backend={backend}
                  active={active === backend.id}
                />
              </>
            ) : (
              <>
                <SubagentModelSettings backend={backend} disabled={working} />
                <BackendModelSettings
                  backend={backend}
                  active={visible && active === backend.id}
                />
              </>
            )}
            {["claude", "agy"].includes(backend.type) && (
              <ProxySettings backend={backend} disabled={working} />
            )}
          </section>
        );
      })}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
