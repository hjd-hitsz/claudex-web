import React, { useEffect, useId, useRef, useState } from "react";
import { RefreshCw, Settings, Wallet } from "lucide-react";
import { useStore, set, refreshUsage, refreshAccount } from "../../store.js";
import {
  agyAccountName,
  agyAccountStatus,
} from "../../domain/account-identity.js";
import antigravityIcon from "../../assets/antigravity.svg";
import { providerBrandIcons } from "../../assets/providers/brand-icons.js";
import {
  quotaSnapshot,
  quotaCreditsText,
  quotaExtraUsageText,
  quotaLabel,
  quotaPlan,
  quotaRemaining,
  quotaResetText,
  quotaShortLabel,
  quotaWindows,
} from "../../domain/account-usage.js";

import { currentBackendId, backendReady } from "../../domain/backends.js";

function UsageMeters({ usage }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "hidden") setNow(Date.now());
    };
    tick();
    const interval = setInterval(tick, 30000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return quotaWindows(usage).map((window, index) => {
    const remaining = quotaRemaining(window);
    const label = quotaLabel(window.windowDurationMins, window.label);
    return (
      <div
        className="usage-meter"
        data-level={remaining <= 10 ? "low" : "normal"}
        key={index}
      >
        <div>
          <span>{label}</span>
          <b>
            {Math.round(remaining)}% <span>剩余</span>
          </b>
        </div>
        <progress value={remaining} max="100" aria-label={`${label}剩余`} />
        {window.resetsAt && (
          <small className="quota-reset">
            <span>{quotaResetText(window.resetsAt, now)}</span>
            <span aria-hidden="true">·</span>
            <time dateTime={new Date(window.resetsAt * 1000).toISOString()}>
              {new Date(window.resetsAt * 1000).toLocaleString("zh-CN", {
                month: "long",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
              })}
            </time>
          </small>
        )}
      </div>
    );
  });
}

export function AccountFooter() {
  const s = useStore();
  const backendId = currentBackendId(s);
  const codex = backendId === "codex";
  const agy = backendId === "agy";
  const connected = s.connected && backendReady(s);
  const quotaEnabled = codex
    ? !s.account || s.account.type === "chatgpt"
    : agy
      ? s.account?.usageSupported !== false
      : s.account?.usageSupported === true;
  const provider =
    !codex && !agy && s.providers?.find(({ id }) => id === s.providerId);
  const brandIcon = agy
    ? antigravityIcon
    : providerBrandIcons.get(provider?.icon);
  const [expanded, setExpanded] = useState(false);
  const footer = useRef(null);
  const toggle = useRef(null);
  const detailsId = useId();
  useEffect(() => {
    if (!expanded) return;
    const close = (event) => {
      if (footer.current && !footer.current.contains(event.target))
        setExpanded(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [expanded]);
  useEffect(
    () => setExpanded(false),
    [
      s.account?.email,
      s.account?.type,
      backendId,
      s.providerId,
      !codex && !agy && s.cwd,
    ],
  );
  useEffect(() => {
    if (!connected || (!quotaEnabled && !agy)) return;
    const refresh = () => {
      if (document.visibilityState !== "hidden") {
        if (agy) refreshAccount().then(refreshUsage);
        else refreshUsage();
      }
    };
    refresh();
    const interval = setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [connected, quotaEnabled, backendId, s.providerId, !agy && s.cwd]);

  useEffect(() => {
    if (!connected || !quotaEnabled) return;
    const resets = quotaWindows(s.usage)
      .map((window) => window.resetsAt * 1000 + 1000)
      .filter((reset) => reset > Date.now());
    if (!resets.length) return;
    const timer = setTimeout(
      () => {
        if (document.visibilityState !== "hidden") refreshUsage();
      },
      Math.min(Math.min(...resets) - Date.now(), 2147483647),
    );
    return () => clearTimeout(timer);
  }, [connected, s.usage, quotaEnabled, backendId, s.providerId, s.cwd]);

  const windows = quotaWindows(s.usage);
  const hasWindows = windows.length > 0;
  const summaryWindows = agy ? windows.slice(0, 2) : windows;
  const amounts = quotaSnapshot(s.usage)?.amounts || [];
  const balances = quotaSnapshot(s.usage)?.balances || [];
  const money = (value, currency) =>
    Number(value).toLocaleString("zh-CN", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  const credits = quotaCreditsText(s.usage);
  const extraUsage = quotaExtraUsageText(s.usage);
  const plan = quotaPlan(s.account, s.usage);
  const name = codex
    ? s.account?.email?.split("@")[0] || plan || "Codex"
    : agy
      ? agyAccountName(s.account)
      : provider?.name || s.account?.email?.split("@")[0] || "Claude Code";
  const apiAccount = s.account && !quotaEnabled;
  const stale =
    (s.usageError || s.usage?.status === "stale" || !connected) &&
    (hasWindows ||
      balances.length > 0 ||
      amounts.length > 0 ||
      credits !== null ||
      extraUsage !== null);
  return (
    <div
      className="account-card"
      aria-busy={agy && s.accountLoading}
      ref={footer}
      onKeyDown={(event) => {
        if (event.key === "Escape" && expanded) {
          event.stopPropagation();
          event.preventDefault();
          setExpanded(false);
          toggle.current?.focus();
        }
      }}
    >
      {expanded && quotaEnabled && (
        <section
          id={detailsId}
          className="account-quota"
          aria-label="账户额度"
          aria-busy={s.usageLoading || (agy && s.accountLoading)}
        >
          <div className="account-quota-heading">
            <span>额度</span>
            {stale && (
              <span
                className="quota-stale"
                title={s.usageError || "连接恢复后自动更新额度"}
              >
                待更新
              </span>
            )}
            {plan && <span className="account-plan">{plan}</span>}
          </div>
          <UsageMeters usage={s.usage} />
          {amounts.map(({ id, label, remaining }) => (
            <div className="quota-credits" key={id}>
              <span>{label}</span>
              <b>{remaining.toLocaleString("zh-CN")}</b>
            </div>
          ))}
          {balances.map((balance) => (
            <div key={balance.currency}>
              <div className="quota-credits">
                <span>账户余额</span>
                <b>{money(balance.total_balance, balance.currency)}</b>
              </div>
              <div className="quota-credits">
                <span>赠金余额</span>
                <span>{money(balance.granted_balance, balance.currency)}</span>
              </div>
              <div className="quota-credits">
                <span>充值余额</span>
                <span>
                  {money(balance.topped_up_balance, balance.currency)}
                </span>
              </div>
            </div>
          ))}
          {quotaSnapshot(s.usage)?.balanceAvailable === false && (
            <p role="status">当前余额无法用于 API 调用</p>
          )}
          {s.usageError && (
            <button onClick={() => refreshUsage()} disabled={s.usageLoading}>
              重试读取
            </button>
          )}
          {agy && (
            <>
              <p className="quota-observed" role="status">
                {s.accountLoading
                  ? "正在读取账号…"
                  : s.account?.error || "账号观测"}
                {s.account?.observedAt && (
                  <>
                    {" "}
                    ·{" "}
                    <time dateTime={s.account.observedAt}>
                      {new Date(s.account.observedAt).toLocaleString("zh-CN", {
                        hour12: false,
                      })}
                    </time>
                  </>
                )}
              </p>
              {s.usage?.observedAt && (
                <p className="quota-observed">
                  额度观测 ·{" "}
                  <time dateTime={s.usage.observedAt}>
                    {new Date(s.usage.observedAt).toLocaleString("zh-CN", {
                      hour12: false,
                    })}
                  </time>
                </p>
              )}
              <button
                disabled={s.accountLoading}
                onClick={() =>
                  refreshAccount({ force: true }).then(refreshUsage)
                }
              >
                {s.accountLoading ? "正在刷新账号…" : "刷新账号"}
              </button>
            </>
          )}
          {credits !== null && (
            <div className="quota-credits">
              <span>剩余点数</span>
              <b>{credits}</b>
            </div>
          )}
          {extraUsage !== null && (
            <div className="quota-credits">
              <span>额外用量</span>
              <b>{extraUsage}</b>
            </div>
          )}
          {!hasWindows &&
            !balances.length &&
            !amounts.length &&
            credits === null &&
            extraUsage === null && (
              <p
                className="quota-empty"
                role="status"
                title={s.usageError || undefined}
              >
                {apiAccount
                  ? "当前使用 API 账户"
                  : !s.connected
                    ? "连接后自动读取额度"
                    : s.usageError
                      ? "额度暂时不可用"
                      : s.usageLoading || !s.usage
                        ? "正在读取额度…"
                        : "暂无额度数据"}
              </p>
            )}
        </section>
      )}
      <div className="account-row">
        <button
          className="account-button"
          onClick={() => {
            setExpanded(false);
            set({ modal: { type: "settings" } });
          }}
          aria-label="账户与设置"
          title={agy ? s.account?.email || undefined : undefined}
        >
          <span className="avatar">
            {brandIcon ? (
              <img src={brandIcon} alt="" />
            ) : (
              name.slice(0, 1).toUpperCase()
            )}
          </span>
          <span>
            <b>{name}</b>
            <small>
              <i
                className={
                  connected &&
                  (!agy || (s.account?.status === "ready" && !s.accountLoading))
                    ? "online"
                    : ""
                }
              />
              {agy
                ? s.accountLoading
                  ? "正在读取账号…"
                  : agyAccountStatus(s.account, connected)
                : connected
                  ? "已连接"
                  : "正在连接…"}
            </small>
          </span>
        </button>
        {agy && !quotaEnabled && (
          <button
            className="account-settings"
            disabled={s.accountLoading}
            aria-label={s.accountLoading ? "正在刷新账号…" : "刷新账号"}
            title="刷新账号"
            onClick={() => refreshAccount({ force: true }).then(refreshUsage)}
          >
            <RefreshCw size={17} />
          </button>
        )}
        {quotaEnabled && !apiAccount && (
          <button
            ref={toggle}
            className="quota-toggle"
            aria-label={`${expanded ? "收起" : "展开"}额度详情${stale ? "，数据待更新" : ""}`}
            aria-expanded={expanded}
            aria-controls={detailsId}
            title={`${expanded ? "收起" : "查看"}额度详情${stale ? "（待更新）" : ""}`}
            data-stale={stale ? "true" : undefined}
            onClick={() => setExpanded(!expanded)}
          >
            {summaryWindows.map((window, index) => {
              const remaining = quotaRemaining(window);
              return (
                <span
                  className="quota-summary"
                  key={index}
                  role="progressbar"
                  aria-label={`${quotaLabel(window.windowDurationMins, window.label)}剩余`}
                  aria-valuenow={Math.round(remaining)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  data-level={remaining <= 10 ? "low" : "normal"}
                >
                  <span className="quota-ring">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <circle
                        className="quota-ring-track"
                        cx="12"
                        cy="12"
                        r="10"
                      />
                      <circle
                        className="quota-ring-fill"
                        cx="12"
                        cy="12"
                        r="10"
                        pathLength="100"
                        strokeDasharray={`${remaining} 100`}
                        transform="rotate(-90 12 12)"
                        opacity={remaining === 0 ? 0 : 1}
                      />
                    </svg>
                    <span>
                      {quotaShortLabel(
                        window.windowDurationMins,
                        window.shortLabel,
                      )}
                    </span>
                  </span>
                  <span className="quota-number">{Math.round(remaining)}%</span>
                </span>
              );
            })}
            {!hasWindows && (
              <span className="quota-summary">
                <span className="quota-ring quota-ring-outline">
                  {(s.account?.type === "provider" || balances.length > 0) && (
                    <Wallet aria-hidden="true" />
                  )}
                </span>
                <span className="quota-number">
                  {balances.length
                    ? money(balances[0].total_balance, balances[0].currency)
                    : "—"}
                </span>
              </span>
            )}
          </button>
        )}
        <button
          className="account-settings"
          aria-label="设置"
          title="设置"
          onClick={() => {
            setExpanded(false);
            set({ modal: { type: "settings" } });
          }}
        >
          <Settings size={17} />
        </button>
      </div>
    </div>
  );
}
