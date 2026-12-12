import React from "react";
import { post } from "../store";
import type { AgentDescriptor } from "../../src/types";
import { AgentLogo } from "./AgentLogo";
import { IconDownload, IconTrash } from "../icons";

function AgentIcon({ agent }: { agent: AgentDescriptor }): React.JSX.Element {
  return (
    <span className="agent-card-icon">
      <AgentLogo agent={agent} size={18} />
    </span>
  );
}

export function AgentCard({
  agent,
  onSelect,
}: {
  agent: AgentDescriptor;
  onSelect?: () => void;
}): React.JSX.Element {
  const installing = !!agent.installing && !agent.installed;
  return (
    <div className={`agent-card ${agent.installed ? "installed" : ""}`}>
      <AgentIcon agent={agent} />
      <div className="agent-card-main">
        <div className="agent-card-top">
          <span className="agent-card-name" title={agent.name}>
            {agent.name}
          </span>
          {agent.installed && <span className="agent-card-installed">Installed</span>}
        </div>
        {agent.description ? (
          <div className="agent-card-desc" title={agent.description}>
            {agent.description}
          </div>
        ) : (
          <div className="agent-card-desc none">No description</div>
        )}
        <div className="agent-card-kind">
          {agent.installKind ?? agent.source}
          {agent.version ? ` · ${agent.version}` : ""}
        </div>
      </div>
      <div className="agent-card-foot">
        {agent.installed ? (
          <>
            <button
              className="agent-card-btn danger"
              title={`Uninstall ${agent.name}`}
              aria-label={`Uninstall ${agent.name}`}
              onClick={() => post({ type: "uninstallAgent", agentId: agent.id })}
            >
              <IconTrash size={12} />
            </button>
            <button
              className="agent-card-btn primary"
              onClick={() => {
                post({ type: "selectAgent", agentId: agent.id });
                onSelect?.();
              }}
            >
              Open
            </button>
          </>
        ) : (
          <button
            className="agent-card-btn"
            disabled={installing}
            onClick={() => post({ type: "installAgent", agentId: agent.id })}
          >
            {installing ? (
              "Installing…"
            ) : (
              <>
                <IconDownload size={11} /> Install
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}
