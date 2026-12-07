import { backgroundExitCode } from "../../domain/background-task-timing.js";
import React, {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ArrowDown, LoaderCircle, RefreshCw } from "lucide-react";
import { backgroundSnapshots, onEvent, useStore } from "../../store.js";
import { useBackgroundPoll } from "./use-background-poll.js";
import { workspaceDownloadProps } from "../../infrastructure/workspace-files.js";
import { BackgroundCheckTime } from "./background-check-time.jsx";
import { backgroundTaskParams } from "./background-task-address.js";
import {
  backgroundTaskLabels,
  backgroundTaskStatus,
  backgroundTaskActive,
} from "../../../../shared/background-task-state.mjs";
import { BackgroundTasks } from "./background-task-provider.jsx";
import { useBackgroundLogPages } from "./use-background-log-pages.js";

export function BackgroundTaskOutput({ task }) {
  const { connected } = useStore();
  const { stop, stopping, error: stopError } = useContext(BackgroundTasks);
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
  const status = backgroundTaskStatus(result?.status || task.status);
  const pages = useBackgroundLogPages(task, result, owner);
  useEffect(
    () =>
      onEvent(({ method, params }) => {
        if (
          params?.threadId === (task.executionThreadId ?? task.threadId) &&
          ((method === "thread/backgroundTerminals/updated" &&
            params.taskId === task.id) ||
            method === "thread/nativeExecution/updated")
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
        if (backgroundTaskActive(next.status)) {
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
  const output = following ? pages.output : frozen;
  useLayoutEffect(() => {
    if (following && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [following, output]);

  return (
    <section className="background-task-output" aria-label="后台终端输出">
      <div className="background-task-output-status">
        <span role="status">
          {status === "running" && <LoaderCircle className="spin" size={13} />}
          {backgroundTaskLabels[status]}
        </span>
        <div className="background-task-output-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="刷新任务输出"
            title="刷新任务输出"
            onClick={() => setRetry((n) => n + 1)}
          >
            <RefreshCw size={14} />
          </button>
          {backgroundTaskActive(status) && stop && (
            <button
              type="button"
              className="secondary"
              disabled={Boolean(stopping) || (result ?? task).canStop === false}
              title={(result ?? task).stopReason}
              onClick={() =>
                stop(
                  result
                    ? { ...task, ...result, threadId: task.threadId }
                    : task,
                )
              }
            >
              停止
            </button>
          )}
          {backgroundExitCode(result?.exitCode) !== null && (
            <span>退出码 {result.exitCode}</span>
          )}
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
      {backgroundTaskActive(status) && (result ?? task).canStop === false && (
        <small className="background-task-control-reason">
          {(result ?? task).stopReason || "无法单独停止"}
        </small>
      )}
      <BackgroundCheckTime
        className="background-task-output-check"
        task={result ?? task}
      />
      {pages.hasEarlier && (
        <button
          type="button"
          className="secondary"
          disabled={pages.loading}
          onClick={async () => {
            const earlier = await pages.earlier();
            if (earlier !== undefined) {
              setFrozen(earlier);
              setFollowing(false);
              requestAnimationFrame(() => {
                if (scroll.current) scroll.current.scrollTop = 0;
              });
            }
          }}
        >
          {pages.loading ? "正在读取…" : "查看更早输出"}
        </button>
      )}
      {pages.error && (
        <p role="alert" className="inline-error">
          {pages.error}
        </p>
      )}
      <div className="background-task-output-body">
        {!result && !error ? (
          <div className="background-task-empty" role="status">
            正在读取任务输出…
          </div>
        ) : result && !output ? (
          <div className="background-task-empty">
            <p>
              {backgroundTaskActive(status)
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
              if (following && !bottom) setFrozen(pages.output);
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
      {(error || stopError) && (
        <div className="inline-error" role="alert">
          {error || stopError}{" "}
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
