import React, { memo, useEffect, useMemo, useState } from "react";
import type { NoticeAction, Part } from "../../src/protocol/domain";
import type { ViewEntry } from "../model";
import { peekEntry, peekKeys, post, useEntry, useStore } from "../store";
import { PartsView } from "./Parts";
import { ToolCallCard } from "./ToolCall";
import { ElicitationCard, PermissionCard, PlanCard, SubagentCard } from "./Cards";
import { ChangesCard } from "./Changes";
import { IconBrain, IconCheck, IconChevronRight, IconCopy, IconHandoff, IconInfo, IconWarning } from "../icons";

/* ---------------- text helpers ---------------- */

function textOf(parts: readonly Part[]): string {
  return parts
    .filter((p): p is Extract<Part, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

/* Whether an entry has any agent text; entries are immutable, so the answer is kept per object. */
const hasTextCache = new WeakMap<object, boolean>();

function hasAgentText(e: ViewEntry | undefined): boolean {
  if (!e || e.kind !== "agent_message") return false;
  let v = hasTextCache.get(e);
  if (v === undefined) {
    v = e.parts.some((p) => p.type === "text" && /\S/.test(p.text));
    hasTextCache.set(e, v);
  }
  return v;
}

/** The finished turn that ends at `key`: its last agent text time, or undefined when it has no agent text. */
export function turnInfo(key: string): { ts: number } | undefined {
  const keys = peekKeys();
  for (let i = keys.lastIndexOf(key); i >= 0; i--) {
    const e = peekEntry(keys[i]);
    if (!e || e.kind === "user_message") return undefined;
    if (hasAgentText(e)) return { ts: e.ts };
  }
  return undefined;
}

/** Agent text of the turn that ends at `key`, read on demand (Copy). */
function turnText(key: string): string {
  const keys = peekKeys();
  const out: string[] = [];
  for (let i = keys.lastIndexOf(key); i >= 0; i--) {
    const e = peekEntry(keys[i]);
    if (!e || e.kind === "user_message") break;
    if (e.kind === "agent_message") {
      const t = textOf(e.parts);
      if (t) out.unshift(t);
    }
  }
  return out.join("\n\n");
}

/* ---------------- pieces ---------------- */

function MsgActions({ getText, ts, className }: { getText: () => string; ts: number; className: string }): React.JSX.Element {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(t);
  }, [done]);
  const at = new Date(ts);
  return (
    <div className={`msg-actions ${className}`}>
      <button
        className="msg-action"
        title={done ? "Copied" : "Copy"}
        aria-label={done ? "Copied" : "Copy"}
        onClick={() => {
          void navigator.clipboard.writeText(getText());
          setDone(true);
        }}
      >
        {done ? <IconCheck size={12} className="ok" /> : <IconCopy size={12} />}
      </button>
      <time className="msg-time" dateTime={at.toISOString()} title={at.toLocaleString()}>
        {at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
      </time>
    </div>
  );
}

function Thought({ parts, live }: { parts: readonly Part[]; live: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const preview = useMemo(() => {
    if (open) return "";
    // Only the end of a long thought is looked at while it streams.
    const last = parts[parts.length - 1];
    if (live) {
      const tail = last?.type === "text" ? last.text.slice(-400) : "";
      return tail.replace(/\s+/g, " ").trim().slice(-160);
    }
    const first = parts.find((p) => p.type === "text");
    return first?.type === "text" ? first.text.slice(0, 400).replace(/\s+/g, " ").trim().slice(0, 160) : "";
  }, [parts, live, open]);
  return (
    <div className={`thought${open ? " open" : ""}`}>
      <button className={`row-head thought-head${live ? " streaming" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="row-ic">
          <IconBrain size={14} />
        </span>
        <span className="thought-label">{live ? "Thinking" : "Thought"}</span>
        {!open && <span className="thought-preview">{preview}</span>}
        <IconChevronRight size={10} className="row-caret" />
      </button>
      {open && (
        <div className="row-body thought-body">
          <PartsView parts={parts} final={!live} />
        </div>
      )}
    </div>
  );
}

function Disclosure({ line, body }: { line: React.ReactNode; body: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className={`handoff${open ? " open" : ""}`}>
      <button className="divider handoff-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>
          {line}
          <IconChevronRight size={10} className="row-caret" />
        </span>
      </button>
      {open && <pre className="handoff-body">{body}</pre>}
    </div>
  );
}

function Notice({ level, text, description, action }: { level: string; text: string; description?: string; action?: NoticeAction }): React.JSX.Element {
  return (
    <div className={`row-head notice ${level}`} role={level === "error" ? "alert" : undefined}>
      <span className="row-ic notice-ic">{level === "error" || level === "warning" ? <IconWarning size={14} /> : <IconInfo size={14} />}</span>
      <div className="notice-text">
        <div className="notice-title">{text}</div>
        {description && <div className="notice-desc">{description}</div>}
      </div>
      {action && (
        <button className="btn small notice-action" onClick={() => post({ type: "command.run", command: action.command, arg: action.arg })}>
          {action.label}
        </button>
      )}
    </div>
  );
}

function agentName(id: string): string {
  return id;
}

/* ---------------- body by kind ---------------- */

function EntryBody({ entry, live, threadId }: { entry: ViewEntry; live: boolean; threadId: string }): React.JSX.Element | null {
  switch (entry.kind) {
    case "user_message":
      if (!entry.parts.length) return null;
      return (
        <>
          <div className={`msg user${entry.delivery === "failed" ? " failed" : ""}`}>
            <PartsView parts={entry.parts} />
          </div>
          <MsgActions className="user-actions" ts={entry.ts} getText={() => textOf(entry.parts)} />
        </>
      );
    case "agent_message":
      if (!entry.parts.length) return null;
      return (
        <div className={`msg agent${live ? " live" : ""}`}>
          <PartsView parts={entry.parts} links="files" final={!live} />
          {live && <span className="cursor" aria-hidden="true" />}
        </div>
      );
    case "agent_thought":
      if (!entry.parts.length) return null;
      return <Thought parts={entry.parts} live={live} />;
    case "tool_call":
      return <ToolCallCard tool={entry} threadId={threadId} />;
    case "plan":
      return <PlanCard entry={entry} />;
    case "permission":
      return <PermissionCard entry={entry} />;
    case "elicitation":
      return <ElicitationCard entry={entry} />;
    case "subagent":
      return <SubagentCard entry={entry} />;
    case "session_message":
      return (
        <div className="msg session-msg" role="group" aria-label={`Message from ${entry.from} to ${entry.to}`}>
          <div className="session-msg-head dim">
            {entry.from} → {entry.to}
          </div>
          <PartsView parts={entry.parts} />
        </div>
      );
    case "notice":
      return <Notice level={entry.level} text={entry.text} description={entry.description} action={entry.action} />;
    case "compaction":
      return (
        <div className="divider marker">
          <span>{entry.status === "completed" ? "Conversation compacted" : entry.status === "failed" ? `Compaction failed${entry.error ? `: ${entry.error}` : ""}` : "Compacting conversation…"}</span>
        </div>
      );
    case "changes":
      return <ChangesCard entry={entry} />;
    case "handoff":
      return (
        <Disclosure
          body={entry.text}
          line={
            <>
              <IconHandoff size={12} />
              Continued with <AgentName id={entry.toAgentId} /> · {entry.included} message{entry.included === 1 ? "" : "s"} of context
              {entry.omitted > 0 ? ` · ${entry.omitted} omitted` : ""}
            </>
          }
        />
      );
    case "marker":
      return entry.summary ? (
        <Disclosure line={entry.text} body={entry.summary} />
      ) : (
        <div className="divider marker">
          <span>{entry.text}</span>
        </div>
      );
  }
}

function AgentName({ id }: { id: string }): React.JSX.Element {
  const { agents } = useStore("agents");
  return <b>{agents.find((a) => a.id === id)?.name ?? agentName(id)}</b>;
}

/* Row classes keep the names the stylesheet already uses. */
const ROW_CLASS: Partial<Record<ViewEntry["kind"], string>> = {
  user_message: "user",
  agent_message: "agent",
  agent_thought: "thought",
  tool_call: "tool",
};

/**
 * One transcript row. It subscribes to its own entry, so a streamed chunk
 * re-renders this row and nothing else.
 */
export const Row = memo(function Row({
  threadId,
  entryKey,
  live,
  turnEnd,
}: {
  threadId: string;
  entryKey: string;
  /** The row is the newest one and the agent is working. */
  live: boolean;
  /** The row ends a finished turn: show its actions. `last` styles the newest one. */
  turnEnd?: "last" | "earlier";
}): React.JSX.Element | null {
  const entry = useEntry(threadId, entryKey);
  if (!entry) return null;
  // 0.1.x hosts mark the streaming message; 0.2.0 ones stream into the newest entry while the turn runs.
  const streaming = live && entry.streaming !== false;
  const turn = turnEnd ? turnInfo(entryKey) : undefined;
  return (
    <div className={`entry entry-${ROW_CLASS[entry.kind] ?? entry.kind}`}>
      <EntryBody entry={entry} live={streaming} threadId={threadId} />
      {turn && <MsgActions className={`turn-actions${turnEnd === "last" ? " last" : ""}`} ts={turn.ts} getText={() => turnText(entryKey)} />}
    </div>
  );
});
