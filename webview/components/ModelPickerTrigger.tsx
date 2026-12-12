/* The composer's model button. The picker it opens loads on demand. */
import React, { useMemo } from "react";
import { useStore } from "../store";
import { buildPickerAgents, currentModelName, type PickerAgent } from "../modelCatalog";
import { getComposerConfig } from "../configOptions";
import { Tooltip } from "./Popover";
import { optionName } from "./TraitsMenu";
import { IconChevronDown, IconSpinner } from "../icons";

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
export const PICKER_KBD = IS_MAC ? "⌘'" : "Ctrl+'";

export function usePickerAgents(): {
  list: PickerAgent[];
  activeAgentId?: string;
} {
  const s = useStore("agents", "agentModels", "session", "activeAgentId");
  const { agents, agentModels, session } = s;
  const activeAgentId = s.activeAgentId ?? undefined;
  const list = useMemo(
    () => buildPickerAgents(agents, agentModels, session, activeAgentId),
    [agents, agentModels, session, activeAgentId],
  );
  return { list, activeAgentId };
}

/* ---------- trigger ---------- */

export const ModelPickerTrigger = React.memo(function ModelPickerTrigger({
  open,
  onToggle,
  buttonRef,
}: {
  open: boolean;
  onToggle: () => void;
  buttonRef: React.RefObject<HTMLButtonElement>;
}): React.JSX.Element | null {
  const s = useStore("agents", "agentModels", "session", "activeAgentId", "connection");
  const { agents, agentModels, session } = s;
  const activeAgentId = s.activeAgentId ?? undefined;
  const status = s.connection.status;
  const pa = useMemo(() => {
    const active = agents.find((a) => a.id === activeAgentId);
    if (!active) return undefined;
    return buildPickerAgents([{ ...active, installed: true }], agentModels, session, activeAgentId)[0];
  }, [agents, agentModels, session, activeAgentId]);
  if (!pa && !agents.some((a) => a.installed)) return null;
  const model = currentModelName(pa);
  const thought = getComposerConfig(session?.configOptions ?? [], false).primaryThought;
  const effort = session?.agentId === activeAgentId && thought
    ? optionName(thought)
    : undefined;
  const label = pa ? (model ?? pa.agent.name) : "Choose agent";
  const aria = pa
    ? `Agent and model: ${pa.agent.name}${model ? ` · ${model}` : ""}`
    : "Choose agent";
  return (
    <Tooltip
      label={pa ? `${pa.agent.name}${model ? ` · ${model}` : ""}` : "Choose agent"}
      kbd={PICKER_KBD}
      className="config-trigger mp-trigger-wrap"
    >
      <button
        ref={buttonRef}
        className="pill mp-trigger"
        aria-label={aria}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
      >
        {status === "connecting" && <IconSpinner size={12} className="busy" />}
        <span className="pill-label ellipsis">{label}</span>
        {effort && <span className="mp-effort">{effort}</span>}
        <IconChevronDown size={10} className="pill-caret" />
      </button>
    </Tooltip>
  );
});
