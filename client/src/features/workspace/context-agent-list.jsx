import React from "react";
import { ChevronRight, Users } from "lucide-react";
import { delegationLabels } from "../../domain/delegation.js";
import { agentStatusLabels } from "../../domain/sub-agents.js";

function AgentRow({ agent, title, identifier, tooltip, onOpen }) {
  const status =
    (agent.delegation && delegationLabels[agent.status]) ||
    agentStatusLabels[agent.status] ||
    "状态待更新";
  return (
    <button
      type="button"
      className="context-agent-row"
      title={tooltip ?? title}
      onClick={() => onOpen(agent)}
    >
      <Users size={17} />
      <span>
        <span className="context-agent-title">
          <b>{title}</b>
          {identifier && <code>{identifier}</code>}
        </span>
        <span className="context-agent-meta">
          {agent.delegation && <small>{agent.name}</small>}
          <small data-status={agent.status}>{status}</small>
        </span>
      </span>
      <ChevronRight size={14} />
    </button>
  );
}

export function ContextAgentList({ rows, hasRunningTerminals, onOpen }) {
  if (!rows.length && !hasRunningTerminals) return null;
  return (
    <section className="context-agents" aria-label="子代理">
      <div className="context-section-heading">
        <strong>子代理</strong>
        <small>{rows.length}</small>
      </div>
      <div className="context-agent-list">
        {rows.map(({ agent, title, identifier, tooltip }) => (
          <AgentRow
            key={agent.id}
            agent={agent}
            title={title}
            identifier={identifier}
            tooltip={tooltip}
            onOpen={onOpen}
          />
        ))}
      </div>
    </section>
  );
}
