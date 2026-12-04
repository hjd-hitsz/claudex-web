import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, LoaderCircle } from "lucide-react";
import { backgroundSnapshots, onEvent, useStore } from "../../store.js";
import { useBackgroundPoll } from "./use-background-poll.js";
import { workspaceDownloadProps } from "../../infrastructure/workspace-files.js";
import { BackgroundCheckTime } from "./background-check-time.jsx";
import { backgroundTaskParams } from "./background-task-address.js";

const statuses = {
  succeeded: "已完成",
  completed: "已完成",
  failed: "失败",
  cancelled: "已停止",
  stopped: "已停止",
  interrupted: "已中断",
  timed_out: "已超时",
};

export function BackgroundTaskOutput({ task }) {
  const { connected } = useStore();
  const [result, setResult] = useState(
    () => backgroundSnapshots.peek(backgroundTaskParams(task)) || null,
  );
  const finalReads = useRef(0);
  const owner = backgroundSnapshots.scope(
    backgroundTaskParams(task),
    "background-output",
  );
  const previousOwner = useRef(owner);
  const [error, setError] = useState("");
  const [following, setFollowing] = useState(true);
  const [frozen, setFrozen] = useState("");
  const [retry, setRetry] = useState(0);
  const scroll = useRef(null);
  if (previousOwner.current !== owner) {
    previousOwner.current = owner;
    finalReads.current = 0;
    setResult(backgroundSnapshots.peek(backgroundTaskParams(task)) || null);
    setError("");
    setFrozen("");
    setFollowing(true);
  }
  const status = result?.status || task.status;
  useEffect(
    () =>
      onEvent(({ method, params }) => {
        if (
          method === "thread/backgroundTerminals/updated" &&
          params?.threadId === (task.executionThreadId ?? task.threadId) &&
          params.taskId === task.id
        )
          setRetry((attempt) => attempt + 1);
      }),
    [task.executionThreadId, task.threadId, task.id],
  );
  useBackgroundPoll(
    connected,
    1000,
    async (current) => {
      try {
        const next = await backgroundSnapshots.read(backgroundTaskParams(task));
        if (!current()) return true;
        setResult(next);
        setError("");
        if (next.nextOffset < next.bytes) return false;
        if (next.status === "running") {
          finalReads.current = 0;
          return false;
        }
        return ++finalReads.current >= 3;
      } catch (failure) {
        if (!current()) return true;
        setError(failure.message);
        return true;
      }
    },
    JSON.stringify([owner, retry]),
  );
  const output = following ? result?.output : frozen;
  useLayoutEffect(() => {
    if (following && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [following, output]);

  return (
    <section className="background-task-output" aria-label="后台终端输出">
      <div className="background-task-output-status">
        <span role="status">
          {status === "running" && <LoaderCircle className="spin" size={13} />}
          {statuses[status] || "运行中"}
        </span>
        <div className="background-task-output-actions">
          {result?.exitCode != null && <span>退出码 {result.exitCode}</span>}
          {result?.logTruncated && <span>原始日志已截断</span>}
          {result?.truncated && <span>显示最近输出</span>}
          {result?.logPath && (
            <a
              {...workspaceDownloadProps(
                result.logPath,
                "background-terminal.log",
              )}
            >
              {result.logTruncated ? "已保存日志" : "完整日志"}
            </a>
          )}
        </div>
      </div>
      <BackgroundCheckTime
        className="background-task-output-check"
        task={result ?? task}
      />
      <div className="background-task-output-body">
        {result && !output ? (
          <div className="background-task-empty">
            <p>
              {status === "running"
                ? "等待终端输出…"
                : "命令未向终端写入内容。"}
            </p>
            <small>重定向到文件的内容会保存在对应文件中。</small>
          </div>
        ) : (
          <pre
            ref={scroll}
            tabIndex={0}
            onScroll={(event) => {
              const element = event.currentTarget;
              const bottom =
                element.scrollHeight -
                  element.clientHeight -
                  element.scrollTop <=
                8;
              if (following && !bottom) setFrozen(result?.output || "");
              setFollowing(bottom);
            }}
          >
            {output}
          </pre>
        )}
        {!following && (
          <button
            type="button"
            className="icon-button background-task-follow"
            aria-label="回到最新输出"
            title="回到最新输出"
            onClick={() => setFollowing(true)}
          >
            <ArrowDown size={16} />
          </button>
        )}
      </div>
      {error && (
        <div className="inline-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="secondary"
            onClick={() => setRetry((attempt) => attempt + 1)}
          >
            重试
          </button>
        </div>
      )}
    </section>
  );
}
