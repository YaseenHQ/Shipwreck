/* The chrome around the transcript: banners, the empty state, the working
   indicator, the prompt queue, background work, notices and the live region.
   Each reads only the store fields it shows. */
import React, { memo, useMemo, useState } from "react";
import type { AgentDescriptor } from "../../src/types";
import type { BackgroundItem, QueueItem, SessionState } from "../../src/protocol/domain";
import type { ViewEntry } from "../model";
import { dismissNotice, isBusy, peekEntry, peekKeys, peekTerminal, post, useBoundThread, useEntry, useEntryKeys, useStore } from "../store";
import { AgentCard } from "./AgentCard";
import { AgentLogo } from "./AgentLogo";
import { ThreadRow } from "./ThreadRow";
import { activityByThread } from "./Activity";
import {
  IconChevronRight,
  IconEdit,
  IconInfo,
  IconKey,
  IconPackage,
  IconSend,
  IconShipwreck,
  IconStop,
  IconTerminal,
  IconTool,
  IconTrash,
  IconWarning,
  IconX,
  IconAgent,
} from "../icons";

/* ---------------- connection ---------------- */

export const ConnBanner = memo(function ConnBanner(): React.JSX.Element | null {
  const { connection, agents, activeAgentId, authMethods } = useStore("connection", "agents", "activeAgentId", "authMethods");
  const active = agents.find((a) => a.id === activeAgentId);
  if (connection.status === "auth_required" && authMethods.length) {
    return (
      <div className="panel auth-card">
        <div className="panel-title">
          <IconKey size={14} className="elic-ic" />
          <span>Sign in to {active?.name ?? "the agent"}</span>
        </div>
        <div className="panel-actions">
          {authMethods.map((m, i) => (
            <button
              key={m.id}
              className={`btn small${i === 0 ? " primary" : ""}`}
              onClick={() => post({ type: "authenticate", methodId: m.id })}
              title={m.description ?? undefined}
            >
              {m.name}
            </button>
          ))}
        </div>
      </div>
    );
  }
  if (connection.status === "error") {
    return (
      <div className="panel conn-error" role="alert">
        <IconWarning size={14} className="conn-error-ic" />
        <div className="conn-error-text">
          <div>{active?.name ?? "The agent"} couldn't start</div>
          {connection.detail && <div className="conn-error-detail truncate">{connection.detail}</div>}
        </div>
        <button className="btn small" onClick={() => activeAgentId && post({ type: "selectAgent", agentId: activeAgentId })}>
          Retry
        </button>
      </div>
    );
  }
  return null;
});

/* ---------------- empty state ---------------- */

const FEATURED_AGENTS = ["claude-acp", "codex-acp", "gemini"];

export const EmptyState = memo(function EmptyState({ onBrowse }: { onBrowse: () => void }): React.JSX.Element {
  const { agents, connection } = useStore("agents", "connection");
  const installed = agents.filter((a) => a.installed);
  const registry = agents.filter((a) => a.source === "registry");
  const rank = (a: AgentDescriptor) => {
    const i = FEATURED_AGENTS.indexOf(a.id);
    return i < 0 ? FEATURED_AGENTS.length : i;
  };
  const suggested = [...registry].sort((a, b) => rank(a) - rank(b)).slice(0, 3);
  return (
    <div className="empty">
      <div className="empty-hero">
        <div className="empty-mark">
          <IconShipwreck size={40} />
        </div>
        <h2 className="empty-title">{installed.length ? "Choose an agent" : "Install an agent"}</h2>
        <p>
          {installed.length
            ? "Pick an agent to get started. Each one runs locally over the Agent Client Protocol."
            : "Agents run on your machine and talk to the editor over the Agent Client Protocol. Install one to start."}
        </p>
      </div>
      {!installed.length && suggested.length > 0 && (
        <div className="empty-suggest">
          {suggested.map((a) => (
            <AgentCard key={a.id} agent={a} />
          ))}
        </div>
      )}
      {installed.length > 0 && (
        <div className="empty-list" role="list">
          {installed.map((a) => (
            <button key={a.id} role="listitem" className="empty-agent" onClick={() => post({ type: "selectAgent", agentId: a.id })}>
              <span className="empty-agent-logo">
                <AgentLogo agent={a} size={16} />
              </span>
              <span className="empty-agent-name">{a.name}</span>
              {a.version && <span className="empty-agent-ver">{a.version}</span>}
              <IconChevronRight size={11} className="empty-agent-go" />
            </button>
          ))}
        </div>
      )}
      <button className="btn primary" onClick={onBrowse}>
        <IconPackage size={14} /> {installed.length ? "Browse agents" : "Browse all agents"}
      </button>
      {connection.status === "error" && connection.detail && (
        <div className="row-head notice error" role="alert">
          <span className="row-ic notice-ic">
            <IconWarning size={14} />
          </span>
          <div className="notice-text">
            <div className="notice-title">{connection.detail}</div>
          </div>
        </div>
      )}
    </div>
  );
});

/** Shown above an empty chat: the folder's latest threads. */
export const RecentThreads = memo(function RecentThreads({ onAll }: { onAll: () => void }): React.JSX.Element | null {
  const { threads, activeThreadId, workspace, activity, agents } = useStore("threads", "activeThreadId", "workspace", "activity", "agents");
  const acts = useMemo(() => activityByThread(activity, activeThreadId), [activity, activeThreadId]);
  const folder = workspace?.folders[0]?.path;
  const recent = useMemo(
    () => threads.filter((t) => !t.archived && (!folder || t.workspace === folder || t.source)).sort((a, b) => b.updatedAt - a.updatedAt),
    [threads, folder],
  );
  if (!recent.length) return null;
  return (
    <div className="recent">
      <div className="recent-head">Recent chats</div>
      {recent.slice(0, 3).map((t) => (
        <ThreadRow
          key={t.id}
          meta={t}
          agents={agents}
          active={t.id === activeThreadId}
          activity={acts.get(t.id)}
          compact
          onOpen={() => post({ type: "openThread", threadId: t.id })}
        />
      ))}
      <button className="link-btn recent-all" onClick={onAll}>
        View all ({recent.length})
      </button>
    </div>
  );
});

/** The agent's logo in an empty session. */
export const EmptySession = memo(function EmptySession(): React.JSX.Element {
  const { agents, activeAgentId } = useStore("agents", "activeAgentId");
  const active = agents.find((a) => a.id === activeAgentId);
  return <div className="empty-session">{active && <AgentLogo agent={active} size={56} className="empty-logo" />}</div>;
});

/* ---------------- working indicator ---------------- */

/** Whether the newest entry already shows progress on its own. */
function showsProgress(last: ViewEntry | undefined): boolean {
  if (!last) return false;
  switch (last.kind) {
    case "agent_message":
    case "agent_thought":
      return last.streaming !== false && last.parts.length > 0;
    case "tool_call":
      return last.status === "in_progress" || last.status === "pending";
    case "permission":
    case "elicitation":
      return !last.outcome;
    default:
      return false;
  }
}

export function workingLabel(state: SessionState): string | null {
  switch (state) {
    case "requires_action":
      return "Needs your input";
    case "unknown":
      return "Working…";
    case "running":
      return "Working";
    case "idle":
      return null;
  }
}

/** The state of the turn, when nothing on screen is visibly progressing; `requires_action` always shows. */
export const WorkingIndicator = memo(function WorkingIndicator(): React.JSX.Element | null {
  const s = useStore("sessionState", "unresponsive");
  const { threadId, keys } = useEntryKeys();
  const last = useEntry(threadId, keys[keys.length - 1] ?? "");
  const label = workingLabel(s.sessionState);
  if (!isBusy(s) || !label || !keys.length) return null;
  if (s.sessionState !== "requires_action" && showsProgress(last)) return null;
  return (
    <div className={`working state-${s.sessionState}`}>
      {s.sessionState === "requires_action" ? (
        <IconInfo size={13} />
      ) : (
        <span className="working-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
      {label}
    </div>
  );
});

/* ---------------- queue ---------------- */

function QueueRow({ item, threadId }: { item: QueueItem; threadId: string }): React.JSX.Element {
  const [editing, setEditing] = useState<string | null>(null);
  const save = () => {
    if (editing !== null && editing.trim() && editing !== item.text) {
      post({ type: "queue.edit", threadId, itemId: item.itemId, text: editing, attachments: item.attachments });
    }
    setEditing(null);
  };
  return (
    <li className={`queue-item ${item.state}`}>
      {editing !== null ? (
        <textarea
          className="queue-edit"
          aria-label="Edit queued message"
          value={editing}
          autoFocus
          rows={2}
          onChange={(e) => setEditing(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              save();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setEditing(null);
            }
          }}
        />
      ) : (
        <span className="queue-text truncate" title={item.text}>
          {item.text}
          {item.attachments.length > 0 && <span className="dim"> · {item.attachments.length} attached</span>}
        </span>
      )}
      {item.state === "failed" && <span className="queue-err">{item.error ?? "Couldn't send"}</span>}
      {item.state === "sending" ? (
        <span className="dim small">Sending…</span>
      ) : (
        editing === null && (
          <span className="queue-actions">
            <button className="icon-btn ghost" title="Edit" aria-label="Edit queued message" onClick={() => setEditing(item.text)}>
              <IconEdit size={12} />
            </button>
            <button
              className="icon-btn ghost"
              title="Remove"
              aria-label="Remove queued message"
              onClick={() => post({ type: "queue.remove", threadId, itemId: item.itemId })}
            >
              <IconTrash size={12} />
            </button>
            <button
              className="icon-btn ghost"
              title="Send now"
              aria-label="Send queued message now"
              onClick={() => post({ type: "queue.sendNow", threadId, itemId: item.itemId })}
            >
              <IconSend size={12} />
            </button>
          </span>
        )
      )}
    </li>
  );
}

/** Prompts typed while the agent works, sent in order when it is free. */
export const QueueBar = memo(function QueueBar(): React.JSX.Element | null {
  const { queue } = useStore("queue");
  const threadId = useBoundThread();
  if (!queue.length) return null;
  return (
    <section className="queue" aria-label="Queued messages">
      <div className="queue-head dim small">
        {queue.length} queued · sent when the agent finishes
      </div>
      <ol className="queue-list">
        {queue.map((q) => (
          <QueueRow key={q.itemId} item={q} threadId={threadId} />
        ))}
      </ol>
    </section>
  );
});

/* ---------------- background work ---------------- */

function backgroundLabel(b: BackgroundItem): { icon: React.ReactNode; text: string } {
  switch (b.type) {
    case "terminal": {
      const t = peekTerminal(b.terminalId);
      return { icon: <IconTerminal size={12} />, text: t?.command ?? "Terminal" };
    }
    case "tool_call": {
      for (const k of peekKeys()) {
        const e = peekEntry(k);
        if (e?.kind === "tool_call" && e.toolCallId === b.toolCallId) return { icon: <IconTool size={12} />, text: e.title };
      }
      return { icon: <IconTool size={12} />, text: "Tool call" };
    }
    case "subagent": {
      for (const k of peekKeys()) {
        const e = peekEntry(k);
        if (e?.kind === "subagent" && e.childSessionId === b.sessionId) return { icon: <IconAgent size={12} />, text: e.title ?? "Subagent" };
      }
      return { icon: <IconAgent size={12} />, text: "Subagent" };
    }
  }
}

/** Work the agent left running: terminals, tools and subagents. */
export const BackgroundTray = memo(function BackgroundTray(): React.JSX.Element | null {
  const { background } = useStore("background");
  const threadId = useBoundThread();
  const [open, setOpen] = useState(false);
  if (!background?.length) return null;
  return (
    <section className={`bg-tray${open ? " open" : ""}`} aria-label="Background work">
      <button className="bg-tray-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconChevronRight size={10} className="row-caret" />
        {background.length} running in the background
      </button>
      {open && (
        <ul className="bg-tray-list">
          {background.map((b, i) => {
            const { icon, text } = backgroundLabel(b);
            const stop =
              b.type === "terminal"
                ? () => post({ type: "terminal.cancel", threadId, terminalId: b.terminalId })
                : b.type === "tool_call"
                  ? () => post({ type: "tool.cancel", threadId, toolCallId: b.toolCallId })
                  : undefined;
            return (
              <li key={i} className="bg-tray-item">
                {icon}
                <span className="truncate mono">{text}</span>
                <span className="row-fill" />
                {stop && (
                  <button className="icon-btn ghost" title="Stop" aria-label={`Stop ${text}`} onClick={stop}>
                    <IconStop size={10} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
});

/* ---------------- notices and the live region ---------------- */

export const Notices = memo(function Notices(): React.JSX.Element | null {
  const { notices } = useStore("notices");
  if (!notices.length) return null;
  return (
    <div className="notices">
      {notices.map((n) => (
        <div key={n.id} className={`toast ${n.level}`} role="status">
          {n.level === "info" ? <IconInfo size={13} /> : <IconWarning size={13} />}
          <span className="toast-text">{n.text}</span>
          {n.action && (
            <button
              className="link-btn toast-action"
              onClick={() => {
                post({ type: "command.run", command: n.action!.command });
                dismissNotice(n.id);
              }}
            >
              {n.action.label}
            </button>
          )}
          <button className="chip-x" aria-label="Dismiss" onClick={() => dismissNotice(n.id)}>
            <IconX size={10} />
          </button>
        </div>
      ))}
    </div>
  );
});

/** Polite announcements: "Agent finished", "Permission required: …". Never streamed text. */
export const LiveRegion = memo(function LiveRegion(): React.JSX.Element {
  const { announcement } = useStore("announcement");
  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {/* A new key makes a repeated text announce again. */}
      {announcement && <span key={announcement.n}>{announcement.text}</span>}
    </div>
  );
});
