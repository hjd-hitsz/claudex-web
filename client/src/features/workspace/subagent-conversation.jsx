import { useAgentHistoryWindow } from "./use-agent-history-window.js";
import { useAgentHistoryViewport } from "./use-agent-history-viewport.js";
import React, {
  memo,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { LoaderCircle, RefreshCw, Users } from "lucide-react";
import { agentHistory, useStore } from "../../store.js";
import { resourceTarget } from "../../../../shared/backend-identity.mjs";
import { modelChoiceLabel, modelProviderName } from "../../domain/backends.js";
import {
  agentStatusLabels,
  withParentMessages,
} from "../../domain/sub-agents.js";
import { ReadOnlyConversation } from "../conversation/conversation.jsx";
import { IconButton } from "../../ui/primitives.jsx";
import { reasoningEffortLabels } from "../composer/reasoning-effort.jsx";
import { delegationLabels } from "../../domain/delegation.js";
import { SubAgentMetadata } from "./subagent-metadata.jsx";

const AgentTranscript = memo(ReadOnlyConversation);

export function SubAgentConversation({ agent, actions }) {
  const { connected, modelChoices: choices } = useStore();
  const handle = agentHistory.entry(agent);
  const history = useSyncExternalStore(handle.subscribe, handle.snapshot);
  const parentMessages = history.parentMessages;
  const scroll = useRef();
  const content = useRef();
  const heading = useRef();
  const follow = useRef(true);
  const delegated = Boolean(agent.delegation);
  const executorId = agent.delegation?.executorThreadId;
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    handle.start();
  }, [handle, connected]);
  const items = useMemo(
    () => withParentMessages(history.items, parentMessages),
    [history.items, parentMessages],
  );
  const windowed = useAgentHistoryWindow(items, scroll, follow);
  const updateBoundary = useAgentHistoryViewport(
    scroll,
    content,
    windowed.items,
    follow,
  );
  useEffect(() => {
    const element = scroll.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
    updateBoundary();
  }, [history.items, parentMessages, updateBoundary]);
  const turn = history.turns[0];
  const status = delegated ? agent.status : turn?.status || agent.status;
  const model = history.thread?.model || agent.model;
  const backendId =
    agent.delegation?.target || resourceTarget(agent.id).backendId;
  const providerId = history.thread?.providerId || "";
  const choice = choices?.find(
    (entry) =>
      entry.backendId === backendId &&
      entry.providerId === providerId &&
      (entry.model === model || entry.resolvedModel === model),
  );
  const modelLabel = modelChoiceLabel(
    choice || {
      model,
      providerName: modelProviderName(choices, backendId, providerId),
    },
  );
  const effort = history.thread?.reasoningEffort || agent.reasoningEffort;
  return (
    <section
      className="subagent-conversation"
      data-delegated={delegated || undefined}
      aria-label={agent.name + (delegated ? " 委派对话" : "的对话")}
      ref={heading}
      tabIndex={-1}
    >
      <div className="panel-heading">
        <span>
          <Users size={16} />
          <strong>{agent.name}</strong>
        </span>
        {actions}
        {!delegated && (
          <IconButton
            icon={RefreshCw}
            title="刷新子代理对话"
            onClick={() => {
              for (const resource of [
                "body",
                "thread",
                "turns",
                ...(!delegated ? ["messages"] : []),
              ])
                void handle.refresh(resource);
            }}
          />
        )}
      </div>
      <SubAgentMetadata
        status={status}
        label={
          (delegated ? delegationLabels[status] : agentStatusLabels[status]) ||
          "状态待更新"
        }
        model={model && modelLabel}
        effort={effort && (reasoningEffortLabels[effort] || effort)}
        context={history.thread?.context}
      />
      {Object.values(history.errors).some(Boolean) && (
        <div className="subagent-errors">
          {Object.entries(history.errors)
            .filter(([, error]) => error)
            .map(([resource, error]) => (
              <div className="subagent-notice" role="alert" key={resource}>
                <p>
                  {
                    {
                      body: "读取对话",
                      thread: "读取执行信息与上下文",
                      turns: "读取轮次",
                      messages: "读取主代理消息",
                    }[resource]
                  }
                  失败：{error}
                </p>
                <button
                  className="secondary"
                  disabled={history.busy[resource]}
                  onClick={() => handle.refresh(resource)}
                >
                  重试读取
                </button>
              </div>
            ))}
        </div>
      )}
      <div className="subagent-history-viewport">
        <div
          className="subagent-history"
          ref={scroll}
          onScroll={() => {
            windowed.reveal();
            const element = scroll.current;
            follow.current =
              element.scrollHeight - element.scrollTop - element.clientHeight <
              100;
            updateBoundary();
          }}
        >
          <div className="subagent-history-content" ref={content}>
            {connected && history.loading && (
              <p className="subagent-notice" role="status">
                <LoaderCircle size={14} className="spin" />
                正在加载对话，正文就绪后立即显示…
              </p>
            )}
            {!history.loading && !history.errors.body && !items.length && (
              <p className="subagent-notice">
                {delegated && !executorId
                  ? "等待执行端开始。"
                  : "暂无对话记录。"}
              </p>
            )}
            {windowed.earlier && (
              <p className="subagent-notice">向上滚动查看更早的对话</p>
            )}
            <AgentTranscript
              items={windowed.items}
              cwd={history.thread?.cwd}
              turns={history.turns}
              threadId={agent.id}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
