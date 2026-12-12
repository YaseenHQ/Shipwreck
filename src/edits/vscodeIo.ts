/**
 * VS Code bindings for the edit tracker: the file watcher, writes through
 * open buffers, the multi-file review, editor-edit notes, and the
 * long-unfocused rescan. Everything else in src/edits is editor-agnostic.
 */
import * as fsp from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { pathKey } from "./attribution";
import type { DiffContentStore } from "./diffContentStore";
import { diskIo, type EditTracker, type FileIo, type ReviewItem, type ReviewOpener } from "./tracker";
import type { WatchSource } from "./watcher";

/** `FileSystemWatcher` per folder; honours `files.watcherExclude`. */
export const vscodeWatchSource: WatchSource = {
  watch(root, onChange) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), "**/*"));
    const on = (u: vscode.Uri) => onChange(u.fsPath);
    const subs = [w.onDidCreate(on), w.onDidChange(on), w.onDidDelete(on), w];
    return { dispose: () => subs.forEach((s) => s.dispose()) };
  },
};

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function openDocument(p: string): vscode.TextDocument | undefined {
  const k = pathKey(p);
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && pathKey(d.uri.fsPath) === k);
}

/**
 * Restores through the open buffer when there is one, so Ctrl+Z in the editor
 * takes the Undo back. The bytes on disk must still come out exact: when the
 * editor's save changed them (line endings, encoding), the exact bytes win.
 */
export const bufferIo: FileIo = {
  async unsaved(p) {
    const doc = openDocument(p);
    if (!doc?.isDirty) return undefined;
    const text = Buffer.from(doc.getText(), "utf8");
    // The editor shows text without the byte order mark; keep the file's.
    const head = await fsp.readFile(p).then((b) => b.subarray(0, 3), () => undefined);
    return head && UTF8_BOM.equals(head) ? Buffer.concat([UTF8_BOM, text]) : text;
  },
  async write(p, bytes) {
    const doc = openDocument(p);
    let text: string | undefined;
    try {
      text = strictUtf8.decode(bytes);
    } catch {
      text = undefined;
    }
    if (doc && text !== undefined && !text.startsWith("﻿")) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
      if ((await vscode.workspace.applyEdit(edit)) && (await doc.save())) {
        const onDisk = await fsp.readFile(p).catch(() => undefined);
        if (onDisk && Buffer.from(bytes).equals(onDisk)) return;
      }
    }
    await diskIo.write(p, bytes);
  },
  async remove(p) {
    const doc = openDocument(p);
    if (doc) {
      const edit = new vscode.WorkspaceEdit();
      edit.deleteFile(doc.uri, { ignoreIfNotExists: true });
      if (await vscode.workspace.applyEdit(edit)) return;
    }
    await diskIo.remove(p);
  },
};

const decoder = new TextDecoder();

/** Opens changes in the diff editor (one file) or the multi-file diff editor. */
export function diffReviewOpener(store: DiffContentStore): ReviewOpener {
  return {
    async open(title, items: ReviewItem[]) {
      const tuples: [vscode.Uri, vscode.Uri, vscode.Uri][] = [];
      for (const item of items) {
        const file = vscode.Uri.file(item.path);
        const name = path.basename(item.path);
        if (item.binary) {
          tuples.push([file, file, file]);
          continue;
        }
        const left = store.lazyUri(`${name} (before)`, async () => {
          const b = await item.before();
          return b ? decoder.decode(b) : "";
        });
        const right = item.operation === "delete" ? store.uri(`${name} (deleted)`, "") : file;
        tuples.push([file, left, right]);
      }
      if (!tuples.length) return;
      if (tuples.length === 1) {
        const [file, left, right] = tuples[0];
        if (left === right) await vscode.window.showTextDocument(file, { preview: true });
        else await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true });
        return;
      }
      await vscode.commands.executeCommand("vscode.changes", title, tuples);
    },
  };
}

/** Feeds the user's typing into the tracker, so Undo can warn before discarding it. */
export function trackEditorEdits(tracker: Pick<EditTracker, "noteEditorEdit">): vscode.Disposable {
  return vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.document.uri.scheme !== "file" || !e.contentChanges.length) return;
    // Undo/redo of the user's own typing is still the user's edit.
    tracker.noteEditorEdit(e.document.uri.fsPath);
  });
}

/** After a long time unfocused (sleep, a branch switch elsewhere), the next turn starts from a rescan. */
export function rescanAfterUnfocused(tracker: Pick<EditTracker, "markStale">, afterMs = 10 * 60_000): vscode.Disposable {
  let blurredAt: number | undefined;
  return vscode.window.onDidChangeWindowState((s) => {
    if (!s.focused) blurredAt ??= Date.now();
    else {
      if (blurredAt !== undefined && Date.now() - blurredAt > afterMs) tracker.markStale();
      blurredAt = undefined;
    }
  });
}
