import React, { memo, useMemo, useState } from "react";
import type { ChangedFile } from "../../src/protocol/domain";
import type { WorkspaceInfo } from "../../src/types";
import type { EntryOf } from "../model";
import { post, useStore } from "../store";
import { IconFile, IconRedo, IconUndo } from "../icons";

const VISIBLE = 6;

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Basename plus its directory, relative to the workspace folder holding it. */
export function splitPath(path: string, workspace?: WorkspaceInfo): { name: string; dir: string } {
  const p = norm(path);
  const cut = p.lastIndexOf("/");
  const name = cut >= 0 ? p.slice(cut + 1) : p;
  const parent = cut >= 0 ? p.slice(0, cut) : "";
  const folders = workspace?.folders ?? [];
  for (const f of folders) {
    const root = norm(f.path);
    const lowParent = parent.toLowerCase();
    const lowRoot = root.toLowerCase();
    if (lowParent === lowRoot || lowParent.startsWith(lowRoot + "/")) {
      const rel = parent.slice(root.length + 1);
      const dir = folders.length > 1 ? (rel ? `${f.name}/${rel}` : f.name) : rel;
      return { name, dir };
    }
  }
  return { name, dir: parent };
}

function Stats({ add, del }: { add: number; del: number }): React.JSX.Element {
  return (
    <span className="tool-diffstats mono changes-stats">
      <span className="diff-add">+{add}</span>
      <span className="diff-del">−{del}</span>
    </span>
  );
}

const BADGE: Partial<Record<ChangedFile["operation"], string>> = { add: "new", delete: "deleted", move: "moved", copy: "copied" };

function ChangeRow({ entryId, file, workspace }: { entryId: string; file: ChangedFile; workspace?: WorkspaceInfo }): React.JSX.Element {
  const { name, dir } = splitPath(file.path, workspace);
  const settled = file.state === "reverted" || file.state === "kept";
  return (
    <li className={`changes-row${file.state === "reverted" ? " reverted" : ""}${file.attribution === "other" ? " other" : ""}`}>
      <button
        className="changes-file"
        title={file.attribution === "other" ? `${file.path}\nChanged during this turn, not by this agent` : file.path}
        onClick={() => post({ type: "reviewChanges", entryId, path: file.path })}
      >
        <span className="row-ic">
          <IconFile size={13} />
        </span>
        {/* One inline run, so the directory is cut before the name is. */}
        <span className="changes-label">
          <span className="changes-name">{name}</span>
          {dir && <span className="changes-dir">{dir}</span>}
        </span>
        {BADGE[file.operation] && <span className="changes-badge">{BADGE[file.operation]}</span>}
        {file.binary && <span className="changes-badge">binary</span>}
        <span className="row-fill" />
        {settled ? (
          <span className="changes-undone">{file.state === "reverted" ? "Undone" : "Kept"}</span>
        ) : (
          <Stats add={file.add} del={file.del} />
        )}
      </button>
      {!settled && file.attribution !== "other" && (
        <button
          className="changes-undo"
          title="Undo changes"
          aria-label={`Undo changes to ${name}`}
          onClick={() => post({ type: "revertChanges", entryId, path: file.path })}
        >
          <IconUndo size={13} />
        </button>
      )}
      {file.state === "reverted" && (
        <button
          className="changes-undo"
          title="Redo changes"
          aria-label={`Redo changes to ${name}`}
          onClick={() => post({ type: "redoChanges", entryId, path: file.path })}
        >
          <IconRedo size={13} />
        </button>
      )}
    </li>
  );
}

export const ChangesCard = memo(function ChangesCard({ entry }: { entry: EntryOf<"changes"> }): React.JSX.Element {
  const { workspace } = useStore("workspace");
  const [all, setAll] = useState(false);
  const mine = useMemo(() => entry.files.filter((f) => f.attribution !== "other"), [entry.files]);
  const others = entry.files.length - mine.length;
  const totals = useMemo(() => mine.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 }), [mine]);
  const count = mine.length;
  const allSettled = mine.every((f) => f.state === "reverted" || f.state === "kept");
  const anyReverted = mine.some((f) => f.state === "reverted");
  const files = all ? entry.files : entry.files.slice(0, VISIBLE);
  const title = `${count} ${count === 1 ? "file" : "files"} changed${others ? ` · ${others} other` : ""}`;

  return (
    <div className="changes" role="group" aria-label={title}>
      <div className="changes-head">
        <span className="changes-title">{title}</span>
        <Stats add={totals.add} del={totals.del} />
        <span className="row-fill" />
        <button className="changes-btn" onClick={() => post({ type: "reviewChanges", entryId: entry.key })}>
          Review
        </button>
        {!allSettled && (
          <button className="changes-btn" onClick={() => post({ type: "revertChanges", entryId: entry.key })}>
            Undo
          </button>
        )}
        {anyReverted && (
          <button className="changes-btn" onClick={() => post({ type: "redoChanges", entryId: entry.key })}>
            Redo
          </button>
        )}
      </div>
      <ul className="changes-list">
        {files.map((f) => (
          <ChangeRow key={f.path} entryId={entry.key} file={f} workspace={workspace} />
        ))}
      </ul>
      {entry.files.length > VISIBLE && (
        <button className="changes-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show less" : `Show ${entry.files.length - VISIBLE} more`}
        </button>
      )}
    </div>
  );
});
