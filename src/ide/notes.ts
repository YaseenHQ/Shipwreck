/**
 * Code notes: line-anchored review notes the user writes for the agent.
 * Notes collect as comment threads in the editor (and in diff editors) and
 * stay pending until "Send Notes to Agent" turns them into one NoteBatch,
 * which the engine attaches to the thread's next prompt.
 */
import * as path from "node:path";
import * as vscode from "vscode";
import type { ContentBlock, NoteBatch } from "../protocol";

export type Note = NoteBatch["notes"][number];

/** The longest run of backticks in `s`, so a fence around it can be longer. */
function longestBacktickRun(s: string): number {
  let best = 0;
  let run = 0;
  for (const ch of s) {
    run = ch === "`" ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

function lines(r: Note["range"]): string {
  return r.startLine === r.endLine ? `${r.startLine}` : `${r.startLine}-${r.endLine}`;
}

/** A readable label for a note's file: workspace-relative for file URIs. */
export type UriLabel = (uri: string) => string;

const defaultLabel: UriLabel = (uri) => {
  try {
    const u = vscode.Uri.parse(uri);
    return u.scheme === "file" ? vscode.workspace.asRelativePath(u, false) : uri;
  } catch {
    return uri;
  }
};

/**
 * The batch as prompt text: one numbered item per note with its location,
 * the code it is anchored to (fenced so any backticks inside survive) and
 * the note itself. Notes keep their order.
 */
export function formatNoteBatch(batch: NoteBatch, label: UriLabel = defaultLabel): string {
  const out = [`Review notes on the code (${batch.notes.length}). Address each one:`];
  batch.notes.forEach((n, i) => {
    out.push("", `${i + 1}. ${label(n.uri)}:${lines(n.range)}`);
    if (n.quote) {
      const fence = "`".repeat(Math.max(3, longestBacktickRun(n.quote) + 1));
      out.push(fence, n.quote, fence);
    }
    out.push(...n.text.split(/\r?\n/).map((l, j) => (j === 0 ? `Note: ${l}` : l)));
  });
  return out.join("\n");
}

/** The batch as prompt content: the text, then one resource link per file. */
export function noteBatchBlocks(batch: NoteBatch, label: UriLabel = defaultLabel): ContentBlock[] {
  const files = [...new Set(batch.notes.map((n) => n.uri))];
  return [
    { type: "text", text: formatNoteBatch(batch, label) },
    ...files.map((uri): ContentBlock => ({ type: "resource_link", uri, name: path.basename(label(uri)) || uri })),
  ];
}

const AUTHOR = { name: "Note for agent" };

/**
 * The editor side: a CommentController whose threads are the pending
 * notes. Thread ranges move with edits, so a batch uses where the note is
 * now, not where it was written.
 */
export class CodeNotes implements vscode.Disposable {
  private readonly controller: vscode.CommentController;
  private readonly threads = new Map<vscode.CommentThread, { text: string; quote?: string }>();
  private readonly submitted = new vscode.EventEmitter<NoteBatch>();
  /** Fires with each sent batch. */
  readonly onNotesSubmitted = this.submitted.event;

  constructor() {
    this.controller = vscode.comments.createCommentController("shipwreck.notes", "Notes for agent");
  }

  get pending(): number {
    return this.threads.size;
  }

  /**
   * Adds a note on `range` of `uri`: by default the active editor's
   * selection (or cursor line), which also covers either side of a diff.
   */
  async add(uri?: vscode.Uri, range?: vscode.Range, text?: string): Promise<boolean> {
    const editor = vscode.window.activeTextEditor;
    const target = uri ?? editor?.document.uri;
    if (!target) {
      void vscode.window.showInformationMessage("Open a file and select the code the note is about.");
      return false;
    }
    const sel = range ?? (editor && editor.document.uri.toString() === target.toString() ? editor.selection : undefined);
    if (!sel) return false;
    const doc = editor?.document.uri.toString() === target.toString() ? editor.document : undefined;
    const startLine = sel.start.line;
    const endLine = Math.max(startLine, sel.end.character === 0 && sel.end.line > startLine ? sel.end.line - 1 : sel.end.line);
    const body =
      text ??
      (await vscode.window.showInputBox({
        title: `Note for agent on ${path.basename(target.fsPath || target.path)}:${lines({ startLine: startLine + 1, endLine: endLine + 1 })}`,
        prompt: "What should the agent change or check here? Notes are sent together with Send Notes to Agent.",
        ignoreFocusOut: true,
      }));
    if (!body?.trim()) return false;
    const anchor = new vscode.Range(startLine, 0, endLine, doc ? doc.lineAt(endLine).text.length : 0);
    const quote = doc ? doc.getText(anchor) : undefined;
    const thread = this.controller.createCommentThread(target, anchor, [
      { body: body.trim(), mode: vscode.CommentMode.Preview, author: AUTHOR, contextValue: "shipwreck.note" },
    ]);
    thread.canReply = false;
    thread.label = "Pending note for agent";
    thread.contextValue = "shipwreck.note";
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    this.threads.set(thread, { text: body.trim(), quote: quote && quote.length <= 4000 ? quote : undefined });
    return true;
  }

  /** Every pending note as one batch, oldest first; clears them. */
  take(threadId?: string): NoteBatch | undefined {
    if (!this.threads.size) return undefined;
    const notes: Note[] = [...this.threads].map(([t, n]) => {
      const r = t.range ?? new vscode.Range(0, 0, 0, 0);
      return {
        uri: t.uri.toString(),
        range: { startLine: r.start.line + 1, endLine: r.end.line + 1 },
        text: n.text,
        ...(n.quote ? { quote: n.quote } : {}),
      };
    });
    this.clear();
    return { ...(threadId ? { threadId } : {}), notes };
  }

  /** Sends the pending notes. */
  send(threadId?: string): boolean {
    const batch = this.take(threadId);
    if (!batch) {
      void vscode.window.showInformationMessage("There are no pending notes. Select code and run Add Note for Agent first.");
      return false;
    }
    this.submitted.fire(batch);
    return true;
  }

  clear(): void {
    for (const t of this.threads.keys()) t.dispose();
    this.threads.clear();
  }

  dispose(): void {
    this.clear();
    this.controller.dispose();
    this.submitted.dispose();
  }
}
