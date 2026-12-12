import React, { memo, useState } from "react";
import { post } from "../store";
import type { AgentDescriptor, ThreadMeta } from "../../src/types";
import { AgentLogo } from "./AgentLogo";
import { ActivityBadge, type ActivityState } from "./Activity";
import { IconArchive, IconEdit, IconOpenTab, IconPin, IconTrash } from "../icons";

export function relTime(ts: string | number): string {
  const diff = Date.now() - new Date(ts).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function folderName(p?: string): string {
  if (!p) return "No folder";
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

export function ThreadLogos({
  agents,
  meta,
}: {
  agents: AgentDescriptor[];
  meta: ThreadMeta;
}): React.JSX.Element {
  const shown = meta.agents.slice(0, 3);
  return (
    <span className="thread-logos">
      {shown.map((id) => {
        const a = agents.find((x) => x.id === id);
        return a ? (
          <AgentLogo key={id} agent={a} size={14} className="thread-logo" />
        ) : (
          <span key={id} className="thread-logo thread-logo-empty" />
        );
      })}
    </span>
  );
}

export const ThreadRow = memo(function ThreadRow({
  meta,
  agents,
  active,
  compact,
  activity,
  onOpen,
  renaming,
  onStartRename,
  onEndRename,
}: {
  meta: ThreadMeta;
  agents: AgentDescriptor[];
  active?: boolean;
  compact?: boolean;
  activity?: ActivityState;
  onOpen?: () => void;
  renaming?: boolean;
  onStartRename?: () => void;
  onEndRename?: () => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(meta.title);
  const title = meta.title.trim() || <span className="thread-untitled">Untitled chat</span>;
  return (
    <div
      className={`hist-item thread-item${active ? " active" : ""}${activity ? ` act-row-${activity}` : ""}`}
      onDoubleClick={onStartRename}
    >
      {renaming ? (
        <input
          className="thread-rename"
          autoFocus
          aria-label="Thread title"
          defaultValue={meta.title}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              post({ type: "renameThread", threadId: meta.id, title: draft });
              onEndRename?.();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              onEndRename?.();
            }
          }}
          onBlur={onEndRename}
        />
      ) : (
        <button
          className="hist-name btnlike thread-name"
          onClick={onOpen}
          onDoubleClick={onStartRename}
          title={meta.title.trim() || "Untitled chat"}
        >
          <ThreadLogos agents={agents} meta={meta} />
          <span className="thread-title">{title}</span>
          {meta.pinned && !compact && <IconPin size={10} filled className="thread-pin" />}
        </button>
      )}
      {!renaming && (
        <span className="thread-meta">
          {activity && <ActivityBadge state={activity} label={activity !== "done"} />}
          {(!activity || activity === "done") && (
            <span className="thread-time">{relTime(meta.updatedAt)}</span>
          )}
        </span>
      )}
      {!compact && !renaming && (
        <span className="thread-actions">
          <button
            className="icon-btn ghost small"
            title="Open in editor tab"
            aria-label="Open in editor tab"
            onClick={() => post({ type: "openThreadInTab", threadId: meta.id })}
          >
            <IconOpenTab size={12} />
          </button>
          <button
            className="icon-btn ghost small"
            title={meta.pinned ? "Unpin" : "Pin"}
            aria-label={meta.pinned ? "Unpin" : "Pin"}
            onClick={() =>
              post({ type: "setThreadPinned", threadId: meta.id, pinned: !meta.pinned })
            }
          >
            <IconPin size={12} filled={meta.pinned} />
          </button>
          <button
            className="icon-btn ghost small"
            title="Rename"
            aria-label="Rename"
            onClick={onStartRename}
          >
            <IconEdit size={12} />
          </button>
          <button
            className="icon-btn ghost small"
            title={meta.archived ? "Unarchive" : "Archive"}
            aria-label={meta.archived ? "Unarchive" : "Archive"}
            onClick={() =>
              post({
                type: "setThreadArchived",
                threadId: meta.id,
                archived: !meta.archived,
              })
            }
          >
            <IconArchive size={12} />
          </button>
          <button
            className="icon-btn danger small"
            title="Delete thread"
            aria-label="Delete thread"
            onClick={() => post({ type: "deleteThread", threadId: meta.id })}
          >
            <IconTrash size={12} />
          </button>
        </span>
      )}
    </div>
  );
});

export function isImported(threads: ThreadMeta[], agentId: string, sessionId: string): boolean {
  const imp = `imp:${agentId}:${sessionId}`;
  return threads.some(
    (t) => t.id === imp || t.backing.some((b) => b.agentId === agentId && b.sessionId === sessionId),
  );
}
