import React, { memo, useId, useMemo, useState } from "react";
import { IconCheck, IconChevronDown, IconChevronRight, IconFile, IconOpenDiff, IconUndo } from "../icons";
import { isBusy, post, useChangesEntries, useStore } from "../store";
import { splitPath } from "./Changes";

interface OutstandingFile {
  path: string;
  add: number;
  del: number;
  entryIds: string[];
}

function Stats({ add, del }: { add: number; del: number }): React.JSX.Element {
  return (
    <span className="edits-stats mono">
      <span>+{add}</span>
      <span>−{del}</span>
    </span>
  );
}

const fileKey = (p: string) => {
  const normalized = p.replace(/\\/g, "/");
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
};

/** Agent edits not yet kept or undone, across the thread's turns. Recomputes only when a changes entry changes. */
export const EditsBar = memo(function EditsBar(): React.JSX.Element | null {
  const changes = useChangesEntries();
  const s = useStore("sessionState", "unresponsive", "workspace");
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const files = useMemo(() => {
    const byPath = new Map<string, OutstandingFile>();
    for (const entry of changes) {
      for (const file of entry.files) {
        if (file.state === "kept" || file.state === "reverted" || file.attribution === "other") continue;
        const k = fileKey(file.path);
        const existing = byPath.get(k);
        if (existing) {
          existing.add += file.add;
          existing.del += file.del;
          if (!existing.entryIds.includes(entry.key)) existing.entryIds.push(entry.key);
        } else byPath.set(k, { path: file.path, add: file.add, del: file.del, entryIds: [entry.key] });
      }
    }
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [changes]);
  if (!files.length) return null;
  const entryIds = [...new Set(files.flatMap((f) => f.entryIds))];
  const totals = files.reduce((sum, f) => ({ add: sum.add + f.add, del: sum.del + f.del }), { add: 0, del: 0 });
  const busy = isBusy(s);
  const waiting = busy ? "Wait until the agent finishes editing." : undefined;

  return (
    <section className="edits-bar" aria-label="Unreviewed agent edits">
      <div className="edits-head">
        <button className="edits-toggle" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(!expanded)}>
          {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          <span>Edits</span>
          <span className="edits-dot" aria-hidden="true">
            •
          </span>
          <span>
            {files.length} {files.length === 1 ? "file" : "files"}
          </span>
          <Stats {...totals} />
        </button>
        <div className="edits-actions">
          <button className="changes-btn" onClick={() => post({ type: "editsReview", entryIds })}>
            <IconOpenDiff size={12} />
            Review
          </button>
          <button className="changes-btn" disabled={busy} title={waiting} onClick={() => post({ type: "editsUndo", entryIds })}>
            <IconUndo size={12} />
            Undo All
          </button>
          <button className="changes-btn" disabled={busy} title={waiting} onClick={() => post({ type: "editsKeep", entryIds })}>
            <IconCheck size={12} />
            Keep All
          </button>
        </div>
      </div>
      {expanded && (
        <ul className="edits-list" id={listId}>
          {files.map((file) => {
            const { name, dir } = splitPath(file.path, s.workspace);
            const message = { entryIds: file.entryIds, path: file.path };
            return (
              <li className="edits-row" key={file.path}>
                <button className="edits-file" title={file.path} onClick={() => post({ type: "editsReview", ...message })}>
                  <IconFile size={13} />
                  <span className="edits-label">
                    <span>{name}</span>
                    {dir && <span className="edits-dir">{dir}</span>}
                  </span>
                  <Stats add={file.add} del={file.del} />
                </button>
                <div className="edits-row-actions">
                  <button className="changes-btn" aria-label={`Review changes to ${name}`} onClick={() => post({ type: "editsReview", ...message })}>
                    Review
                  </button>
                  <button
                    className="changes-btn"
                    disabled={busy}
                    title={waiting}
                    aria-label={`Undo changes to ${name}`}
                    onClick={() => post({ type: "editsUndo", ...message })}
                  >
                    Undo
                  </button>
                  <button
                    className="changes-btn"
                    disabled={busy}
                    title={waiting}
                    aria-label={`Keep changes to ${name}`}
                    onClick={() => post({ type: "editsKeep", ...message })}
                  >
                    Keep
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
});
