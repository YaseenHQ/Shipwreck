import React, { memo, useEffect, useMemo, useState } from "react";
import { getBlob, post } from "../store";
import { IconFile, IconOpenDiff } from "../icons";
import { diffHunks, diffStats } from "../../src/diffstats";
import type { DiffChange, ToolContentView } from "../../src/protocol/domain";
import type { BlobValue } from "../model";

/* Long diffs render a prefix until asked; the full patch opens in the editor. */
const LINE_CAP = 240;

function Lines({ lines, all }: { lines: { cls: string; text: string }[]; all: boolean }): React.JSX.Element {
  const shown = all ? lines : lines.slice(0, LINE_CAP);
  return (
    <>
      {shown.map((l, j) =>
        l.cls === "hunk" ? (
          <div key={j} className="hunk-head">
            {l.text}
          </div>
        ) : (
          <div key={j} className={`diff-line ${l.cls}`}>
            <span className="diff-sign">{l.cls === "add" ? "+" : l.cls === "del" ? "−" : " "}</span>
            <span className="diff-text">{l.text}</span>
          </div>
        ),
      )}
    </>
  );
}

function classify(line: string): { cls: string; text: string } {
  if (line.startsWith("+")) return { cls: "add", text: line.slice(1) };
  if (line.startsWith("-")) return { cls: "del", text: line.slice(1) };
  return { cls: "ctx", text: line.slice(1) };
}

/** A diff from both texts (0.1.x tool calls carry them inline). */
export function DiffView({
  path,
  oldText,
  newText,
  bare,
}: {
  path: string;
  oldText?: string | null;
  newText: string;
  bare?: boolean;
}): React.JSX.Element {
  const hunks = useMemo(() => diffHunks(oldText, newText), [oldText, newText]);
  const stats = useMemo(() => diffStats(hunks), [hunks]);
  const lines = useMemo(
    () =>
      hunks.flatMap((h) => [
        ...(hunks.length > 1 ? [{ cls: "hunk", text: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@` }] : []),
        ...h.lines.map(classify),
      ]),
    [hunks],
  );
  const [all, setAll] = useState(false);
  const name = path.split(/[\\/]/).pop() ?? path;
  const openDiff = () => post({ type: "openDiff", path, oldText, newText });

  return (
    <div className={`diff${bare ? " bare" : ""}`}>
      {bare ? (
        <button className="diff-open" title="Open diff" aria-label="Open diff" onClick={openDiff}>
          <IconOpenDiff size={12} />
        </button>
      ) : (
        <div className="diff-head">
          <button className="diff-file" title={path} onClick={() => post({ type: "openFile", path })}>
            <IconFile size={12} /> {name}
          </button>
          <span className="diff-stats mono">
            <span className="diff-add">+{stats.add}</span>
            <span className="diff-del">−{stats.del}</span>
          </span>
          <button className="diff-head-btn" onClick={openDiff}>
            Open diff
          </button>
        </div>
      )}
      <div className="diff-body">
        <Lines lines={lines} all={all} />
        {!hunks.length && <div className="diff-empty">No textual changes</div>}
      </div>
      {!all && lines.length > LINE_CAP && (
        <button className="diff-more" onClick={() => setAll(true)}>
          Show {lines.length - LINE_CAP} more lines
        </button>
      )}
    </div>
  );
}

/* Header lines of a git patch that the change list already shows. */
const META = /^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to|copy from|copy to|Binary files )/;

/** A git patch as text (0.2.0 structured diffs); paths come from the change list. */
export function PatchView({ text }: { text: string }): React.JSX.Element {
  const lines = useMemo(() => {
    const out: { cls: string; text: string }[] = [];
    for (const line of text.split("\n")) {
      if (META.test(line)) continue;
      if (line.startsWith("@@")) out.push({ cls: "hunk", text: line });
      else if (line || out.length) out.push(classify(line));
    }
    while (out.length && out[out.length - 1].cls === "ctx" && !out[out.length - 1].text) out.pop();
    return out;
  }, [text]);
  const [all, setAll] = useState(false);
  return (
    <div className="diff bare">
      <div className="diff-body">
        <Lines lines={lines} all={all} />
        {!lines.length && <div className="diff-empty">No textual changes</div>}
      </div>
      {!all && lines.length > LINE_CAP && (
        <button className="diff-more" onClick={() => setAll(true)}>
          Show {lines.length - LINE_CAP} more lines
        </button>
      )}
    </div>
  );
}

const OP_LABEL: Record<DiffChange["operation"], string> = {
  add: "Added",
  delete: "Deleted",
  modify: "Modified",
  move: "Moved",
  copy: "Copied",
};

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts.length > 2 ? parts.slice(-2).join("/") : p;
}

/** Why a change has no text to show, or undefined when it may have one. */
function noPreview(c: DiffChange): string | undefined {
  switch (c.fileType) {
    case "binary":
      return "Binary file";
    case "directory":
      return "Directory";
    case "symlink":
      return "Symbolic link";
    default:
      return undefined;
  }
}

type Diff = Extract<ToolContentView, { type: "diff" }>;

/**
 * A structured diff: the changed paths with their operation, and the patch
 * body fetched from the host when shown. Binary, symlink and directory
 * changes have no body and show a placeholder.
 */
export const StructuredDiff = memo(function StructuredDiff({ diff, bare }: { diff: Diff; bare?: boolean }): React.JSX.Element {
  const [body, setBody] = useState<BlobValue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = diff.patchRef;
  useEffect(() => {
    if (!ref) return;
    let live = true;
    getBlob(ref).then(
      (b) => live && setBody(b),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [ref]);

  if (body?.kind === "texts") {
    return <DiffView path={body.path} oldText={body.oldText} newText={body.newText} bare={bare} />;
  }
  const single = diff.changes.length === 1 ? diff.changes[0] : undefined;
  return (
    <div className="sdiff">
      {!(bare && single && !noPreview(single)) && (
        <ul className="sdiff-files">
          {diff.changes.map((c, i) => (
            <li key={i} className="sdiff-file">
              <span className={`sdiff-op op-${c.operation}`} title={OP_LABEL[c.operation]}>
                {OP_LABEL[c.operation]}
              </span>
              <button className="diff-file mono" title={c.path} onClick={() => post({ type: "openFile", path: c.path })}>
                {c.oldPath && (c.operation === "move" || c.operation === "copy") ? `${shortPath(c.oldPath)} → ` : ""}
                {shortPath(c.path)}
              </button>
              {noPreview(c) && <span className="dim sdiff-note">{noPreview(c)}</span>}
            </li>
          ))}
        </ul>
      )}
      {ref ? (
        error ? (
          <div className="diff-empty">{error}</div>
        ) : body?.kind === "patch" ? (
          <PatchView text={body.text} />
        ) : (
          <div className="diff-empty dim">Loading diff…</div>
        )
      ) : diff.changes.every(noPreview) ? null : (
        <div className="diff-empty dim">No patch from the agent</div>
      )}
    </div>
  );
});
