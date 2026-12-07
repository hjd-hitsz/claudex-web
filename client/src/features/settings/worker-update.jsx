import React, { useState } from "react";
import { rpc } from "../../store.js";

const labels = {
  synced: "已同步",
  protected: "现有执行已保护",
  updating: "更新中",
  failed: "更新失败",
  withdrawn: "更新已撤回",
};
export function WorkerUpdate({ update, label = "执行服务" }) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState("");
  if (!update) return null;
  const actual = update.actual || {};
  const target = update.target || {};
  return (
    <div className="worker-update" data-phase={update.phase}>
      <div className="worker-update-status">
        <span role="status">
          {label} · {labels[update.phase] || "正在核对"}
        </span>
        {update.phase === "failed" && (
          <button
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              setError("");
              try {
                await rpc("lan/updates/retry");
              } catch (e) {
                setError(e.message);
              } finally {
                setRetrying(false);
              }
            }}
          >
            {retrying ? "正在核对…" : "重试"}
          </button>
        )}
      </div>
      {(update.error || update.reason || error) && (
        <p>{error || update.error || update.reason}</p>
      )}
      <details>
        <summary>更新诊断</summary>
        <dl>
          <dt>部署代次</dt>
          <dd>
            {actual.deployment?.generation ?? "旧执行服务"} →{" "}
            {target.generation ?? update.generation}
          </dd>
          <dt>进程</dt>
          <dd>
            {actual.pid || "待连接"}
            {actual.startedAt
              ? ` · ${new Date(actual.startedAt).toLocaleString()}`
              : ""}
          </dd>
          <dt>实际修订</dt>
          <dd>{actual.revision?.hash || "未报告"}</dd>
          <dt>目标修订</dt>
          <dd>{target.revision?.hash || "待发布"}</dd>
          {(target.cli || actual.cli) && (
            <>
              <dt>磁盘 AGY</dt>
              <dd>
                {update.diskCli?.version || target.cli?.version || "未启用"}
              </dd>
              <dt>Worker AGY</dt>
              <dd>{actual.cli?.version || "未报告"}</dd>
              <dt>活动 ACP</dt>
              <dd>
                {actual.acp?.map((v) => v.version).join("、") ||
                  `无活动进程（启动握手 ${actual.acpVersion || "未报告"}）`}
              </dd>
            </>
          )}
          {target.cli?.realpath && (
            <>
              <dt>目标路径</dt>
              <dd>{target.cli.realpath}</dd>
            </>
          )}
          {update.failedAt && (
            <>
              <dt>失败时间</dt>
              <dd>{new Date(update.failedAt).toLocaleTimeString()}</dd>
            </>
          )}
        </dl>
      </details>
    </div>
  );
}
