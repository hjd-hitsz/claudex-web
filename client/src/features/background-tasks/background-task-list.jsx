import React from "react";
import { ChevronRight, Square, TerminalSquare } from "lucide-react";
import { BackgroundCheckTime } from "./background-check-time.jsx";
import { backgroundTaskKey } from "./background-task-address.js";

export function backgroundTaskGroups(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    const owner = task.owner;
    const nested = Boolean(owner?.agentLabel);
    const kind = owner?.kind ?? "main";
    const id = kind === "delegation" ? owner.id.split("/")[0] : owner?.id;
    const key = JSON.stringify([kind, id]);
    if (!groups.has(key))
      groups.set(key, {
        key,
        id,
        kind,
        title: owner?.label || id?.slice(0, 8) || "",
        tasks: [],
        agents: new Map(),
      });
    const group = groups.get(key);
    if (!nested) {
      group.tasks.push(task);
      continue;
    }
    if (!group.agents.has(owner.id))
      group.agents.set(owner.id, {
        key: owner.id,
        id: owner.id,
        kind: "agent",
        title: owner.agentLabel,
        tasks: [],
      });
    group.agents.get(owner.id).tasks.push(task);
  }
  return [...groups.values()];
}

const kinds = { main: "主会话", delegation: "委派会话", agent: "子代理" };

function GroupHeading({ group, onOpen, duplicate }) {
  return (
    <div className="background-task-group-heading">
      <small>{kinds[group.kind]}</small>
      {group.title && (
        <strong className="background-task-group-name" title={group.title}>
          {group.title}
        </strong>
      )}
      {duplicate && <code>{group.id.slice(-8)}</code>}
      {onOpen && (
        <button
          type="button"
          title={`打开${kinds[group.kind]}详情`}
          aria-label={`打开${kinds[group.kind]}详情 ${group.title}`}
          className="icon-button"
          onClick={onOpen}
        >
          <ChevronRight size={14} />
        </button>
      )}
    </div>
  );
}

function TerminalRows({ tasks, stopping, stop, onSelect }) {
  if (!tasks.length) return null;
  const names = new Map();
  for (const task of tasks)
    names.set(task.title, (names.get(task.title) ?? 0) + 1);
  return (
    <ul>
      {tasks.map((task) => {
        const duplicate = names.get(task.title) > 1;
        const identifier = duplicate ? task.id.slice(-8) : null;
        const sameTitle = duplicate ? `（${identifier}）` : "";
        const elapsed = task.startedAt
          ? Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000))
          : null;
        return (
          <li className="background-task-row" key={backgroundTaskKey(task)}>
            <button
              type="button"
              className="background-task-select"
              title={task.title}
              onClick={() => onSelect(task)}
            >
              <TerminalSquare size={15} />
              <span>
                <span className="background-task-title">
                  <strong>{task.title}</strong>
                  {identifier && <code>{identifier}</code>}
                </span>
                {(elapsed !== null || task.nextCheckAt) && (
                  <span className="background-task-times">
                    {elapsed !== null && <small>已运行 {elapsed} 秒</small>}
                    <BackgroundCheckTime task={task} />
                  </span>
                )}
              </span>
            </button>
            <button
              type="button"
              className="icon-button"
              title="停止"
              aria-label={`停止 ${task.title}${sameTitle}`}
              disabled={Boolean(stopping)}
              onClick={() => stop(task)}
            >
              <Square size={13} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function BackgroundTaskList({
  tasks,
  groups,
  stopping,
  error,
  stale,
  stop,
  onSelect,
  openGroup,
}) {
  if (!tasks.length && !error) return null;
  const names = new Map();
  for (const group of groups) {
    const name = JSON.stringify([group.kind, group.title]);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const rowProps = { stopping, stop, onSelect };
  return (
    <section className="context-background-tasks" aria-label="后台终端">
      <div className="context-section-heading">
        <strong>后台终端</strong>
        {tasks.length > 0 && (
          <small>{stale ? "待更新" : `${tasks.length} 个运行中`}</small>
        )}
      </div>
      <div className="background-task-groups">
        {groups.map((group) => (
          <div
            key={group.key}
            className="background-task-group"
            role="group"
            aria-label={[kinds[group.kind], group.title]
              .filter(Boolean)
              .join(" ")}
          >
            <GroupHeading
              group={group}
              onOpen={openGroup(group.id)}
              duplicate={
                names.get(JSON.stringify([group.kind, group.title])) > 1
              }
            />
            <TerminalRows tasks={group.tasks} {...rowProps} />
            {[...group.agents.values()].map((agent) => (
              <div
                className="background-task-agent-group"
                key={agent.key}
                role="group"
                aria-label={`子代理 ${agent.title}`}
              >
                <GroupHeading group={agent} />
                <TerminalRows tasks={agent.tasks} {...rowProps} />
              </div>
            ))}
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
    </section>
  );
}
