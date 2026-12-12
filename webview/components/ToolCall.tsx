import React, { Suspense, lazy, memo, useMemo, useState } from "react";
import type { ToolStatus } from "../../src/protocol/domain";
import type { EntryOf } from "../model";

/* Diffs (and the diff library for 0.1.x inline diffs) load with the first diff shown. */
const StructuredDiff = lazy(() => import("./DiffView.js").then((m) => ({ default: m.StructuredDiff })));
import { PartView } from "./Parts";
import { post, useStore, useTerminal } from "../store";
import {
  IconChevronRight,
  IconEdit,
  IconFetch,
  IconFile,
  IconMove,
  IconOpenDiff,
  IconPause,
  IconRead,
  IconSearch,
  IconSpinner,
  IconStop,
  IconSwitch,
  IconTerminal,
  IconThink,
  IconTool,
  IconTrash,
  IconX,
} from "../icons";

export function kindIcon(kind?: string, size = 14): React.JSX.Element {
  switch (kind) {
    case "read":
      return <IconRead size={size} />;
    case "edit":
      return <IconEdit size={size} />;
    case "delete":
      return <IconTrash size={size} />;
    case "move":
      return <IconMove size={size} />;
    case "search":
      return <IconSearch size={size} />;
    case "execute":
      return <IconTerminal size={size} />;
    case "think":
      return <IconThink size={size} />;
    case "fetch":
      return <IconFetch size={size} />;
    case "switch_mode":
      return <IconSwitch size={size} />;
    default:
      return <IconTool size={size} />;
  }
}

export function StatusBadge({ status }: { status: ToolStatus }): React.JSX.Element | null {
  switch (status) {
    case "completed":
      return null;
    case "failed":
      return (
        <span className="tool-status err">
          <IconX size={11} /> Failed
        </span>
      );
    case "cancelled":
      return (
        <span className="tool-status cancelled">
          <IconX size={11} /> Cancelled
        </span>
      );
    case "paused":
      return (
        <span className="tool-status paused">
          <IconPause size={11} /> Paused
        </span>
      );
    case "in_progress":
      return <IconSpinner size={12} className="tool-status busy" />;
    case "pending":
      return <IconSpinner size={12} className="tool-status pending" />;
  }
}

export function shortPath(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts.length > 2 ? parts.slice(-2).join("/") : p;
}

/** Agents often wrap commands in backticks; the row styles them instead. */
function cleanTitle(t: string): string {
  const m = /^`([^`]+)`$/.exec(t.trim());
  return m ? m[1] : t;
}

function commandOf(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as { command?: unknown; args?: unknown; cmd?: unknown };
  const cmd = typeof r.command === "string" ? r.command : typeof r.cmd === "string" ? r.cmd : undefined;
  if (Array.isArray(r.command)) return r.command.map(String).join(" ");
  if (!cmd) return undefined;
  return Array.isArray(r.args) ? [cmd, ...r.args.map(String)].join(" ") : cmd;
}

/** Terminal text for display: escape sequences and control characters removed. */
export function plainTerminalText(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-Z\\-_]/g, "")
    .replace(/\r/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

const TAIL_LINES = 12;

/** A terminal's output, appended by offset from the host; cleaned once per change. */
export const TerminalBlock = memo(function TerminalBlock({
  terminalId,
  command,
}: {
  terminalId: string;
  command?: string;
}): React.JSX.Element {
  const term = useTerminal(terminalId);
  const [showAll, setShowAll] = useState(false);
  const output = term?.output ?? "";
  const lines = useMemo(() => plainTerminalText(output).replace(/\n$/, "").split("\n"), [output]);
  const text = lines.length > 1 || lines[0] ? lines : [];
  const exit = term?.exit;
  const cmd = command ?? term?.command;
  return (
    <div className="term">
      <div className="term-head">
        <IconTerminal size={12} />
        <span>Terminal</span>
        {exit && (
          <span className={`term-exit${exit.code !== 0 ? " err" : ""}`}>
            {exit.signal ? `signal ${exit.signal}` : `exit ${exit.code ?? "?"}`}
          </span>
        )}
        {term?.live && (
          <button className="term-open" title="Open terminal" onClick={() => post({ type: "revealTerminal", terminalId })}>
            Open terminal <IconOpenDiff size={11} />
          </button>
        )}
      </div>
      {cmd && (
        <pre className="term-cmd">
          <span className="term-prompt" aria-hidden="true">
            $
          </span>
          {cmd}
        </pre>
      )}
      {text.length > 0 && (
        <pre className="term-output" tabIndex={0} aria-label="Terminal output">
          {(showAll ? text : text.slice(-TAIL_LINES)).join("\n")}
        </pre>
      )}
      {(text.length > TAIL_LINES || term?.truncated) && (
        <div className="term-foot">
          {term?.truncated && <span>Earlier output omitted</span>}
          {text.length > TAIL_LINES && (
            <button className="term-toggle" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}>
              {showAll ? "Show less" : "Show all"}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

const RUNNING = new Set<ToolStatus>(["pending", "in_progress", "paused"]);

export const ToolCallCard = memo(function ToolCallCard({
  tool,
  threadId,
}: {
  tool: EntryOf<"tool_call">;
  threadId: string;
}): React.JSX.Element {
  const { hostProtocol } = useStore("hostProtocol");
  const content = tool.content;
  const hasBody =
    content.length > 0 || (tool.locations?.length ?? 0) > 1 || tool.rawInput !== undefined || tool.rawOutput !== undefined;
  const diffs = useMemo(() => content.filter((c) => c.type === "diff"), [content]);
  // Diffs are the interesting payload: reveal them at once. Terminal output and raw blobs stay collapsed.
  const [open, setOpen] = useState(diffs.length > 0);

  const stats = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const c of diffs) {
      if (c.type !== "diff") continue;
      add += c.stats.add;
      del += c.stats.del;
    }
    return { add, del };
  }, [diffs]);

  // Titles are plain text.
  const title = cleanTitle(tool.title || tool.name || "Tool call");
  const loc = tool.locations?.[0];
  const locText = loc ? shortPath(loc.path) : "";
  const locName = loc?.path.split(/[\\/]/).pop() ?? "";
  // The title often already names the file ("Read registry.ts").
  const showLoc = !!loc && !(locName && title.includes(locName));
  const command = tool.toolKind === "execute" ? commandOf(tool.rawInput) : undefined;
  const singleDiff = diffs.length === 1;
  const canStop = hostProtocol === 2 && tool.canCancel && RUNNING.has(tool.status);

  const head = (
    <>
      <span className="row-ic tool-kind">{kindIcon(tool.toolKind)}</span>
      <span className={`tool-title${tool.toolKind === "execute" ? " mono" : ""}`}>{title}</span>
      {showLoc && (
        <span className="tool-loc mono" title={loc.path}>
          {locText}
          {loc.line != null ? `:${loc.line}` : ""}
        </span>
      )}
      {stats.add + stats.del > 0 && (
        <span className="tool-diffstats mono">
          {stats.add > 0 && <span className="diff-add">+{stats.add}</span>}
          {stats.del > 0 && <span className="diff-del">−{stats.del}</span>}
        </span>
      )}
      <span className="row-fill" />
      {tool.background && <span className="tool-bg">Background</span>}
      <StatusBadge status={tool.status} />
      {hasBody && <IconChevronRight size={10} className="row-caret tool-caret" />}
    </>
  );

  return (
    <div className={`tool ${tool.status}${open ? " open" : ""}`}>
      <div className="tool-row">
        {hasBody ? (
          <button className="row-head tool-head" onClick={() => setOpen(!open)} aria-expanded={open} title={title}>
            {head}
          </button>
        ) : (
          <div className="row-head tool-head" title={title}>
            {head}
          </div>
        )}
        {canStop && (
          <button
            className="tool-stop"
            title="Stop this tool"
            aria-label={`Stop ${title}`}
            onClick={() => post({ type: "tool.cancel", threadId, toolCallId: tool.toolCallId })}
          >
            <IconStop size={10} />
          </button>
        )}
      </div>
      {open && hasBody && (
        <div className="row-body tool-body">
          {tool.locations && tool.locations.length > 1 && (
            <div className="tool-locs">
              {tool.locations.map((l, i) => (
                <button
                  key={i}
                  className="chip link"
                  onClick={() => post({ type: "openFile", path: l.path, line: l.line })}
                  title={l.path}
                >
                  <IconFile size={12} /> {shortPath(l.path)}
                  {l.line != null ? `:${l.line}` : ""}
                </button>
              ))}
            </div>
          )}
          {content.map((c, i) => {
            switch (c.type) {
              case "diff":
                return (
                  <Suspense key={i} fallback={<div className="diff-empty dim">Loading diff…</div>}>
                    <StructuredDiff diff={c} bare={singleDiff} />
                  </Suspense>
                );
              case "terminal":
                return <TerminalBlock key={i} terminalId={c.terminalId} command={command} />;
              case "content":
                return <PartView key={i} part={c.part} />;
              case "session":
                return (
                  <div key={i} className="dim small">
                    Runs in a subagent session
                  </div>
                );
              case "unsupported":
                return (
                  <div key={i} className="dim small">
                    [{c.originalType} content is not shown]
                  </div>
                );
            }
          })}
          {tool.rawOutput !== undefined && <RawBlock label="Output" value={tool.rawOutput} />}
          {!content.length && tool.rawInput !== undefined && <RawBlock label="Input" value={tool.rawInput} />}
        </div>
      )}
    </div>
  );
});

function RawBlock({ label, value }: { label: string; value: unknown }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const { preview, text } = useMemo(() => {
    try {
      return {
        preview: typeof value === "string" ? value : JSON.stringify(value),
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      };
    } catch {
      return { preview: String(value), text: String(value) };
    }
  }, [value]);
  if (!text?.trim()) return <></>;
  return (
    <div className={`raw${open ? " open" : ""}`}>
      <button className="raw-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <IconChevronRight size={10} className="row-caret" />
        <span className="raw-label">{label}</span>
        {!open && <span className="raw-preview mono">{preview.slice(0, 300)}</span>}
      </button>
      {open && <pre className="raw-body">{text}</pre>}
    </div>
  );
}
