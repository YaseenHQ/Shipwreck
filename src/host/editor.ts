/**
 * Editor-side actions the chat views ask for: file search for @-mentions,
 * attachments from URIs, opening files and text diffs, the workspace line
 * (folders and git branch), and the "Add to chat" commands.
 */

import * as path from "node:path";
import * as vscode from "vscode";
import type { DiffContentStore } from "../edits/diffContentStore";
import { attachmentFromBytes, attachmentSizeError, imageMimeType } from "../engine/prompt";
import { enclosingSymbolAttachment, selectionAttachment } from "../editorContext";
import { terminalSelection } from "../editorIntegration";
import { parseFileRef, resolveFileRef } from "../fileRefs";
import type { Attachment, MentionResult, WorkspaceInfo } from "../types";

export function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

/** Fuzzy workspace file search for @-mentions: name prefix first, then path segment, then anywhere. */
export async function mentionSearch(query: string): Promise<MentionResult[]> {
  const files = await vscode.workspace.findFiles("**/*", undefined, 200);
  const q = query.trim().toLowerCase();
  const scored: { uri: vscode.Uri; name: string; path: string; s: number }[] = [];
  for (const uri of files) {
    const rel = vscode.workspace.asRelativePath(uri, false);
    const name = path.basename(rel);
    let s = 0;
    if (q) {
      const hay = `${name}\n${rel}`.toLowerCase();
      let i = -1;
      let ok = true;
      for (const ch of q) {
        i = hay.indexOf(ch, i + 1);
        if (i < 0) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      s = name.toLowerCase().startsWith(q) ? 0 : rel.toLowerCase().includes(`/${q}`) ? 1 : 2;
    }
    scored.push({ uri, name, path: rel, s });
  }
  scored.sort((a, b) => a.s - b.s || a.path.localeCompare(b.path));
  return scored.slice(0, 50).map(({ uri, name, path: p }) => ({ uri: uri.toString(), name, path: p }));
}

/** Dropped or picked URIs as composer attachments; images are read inline, within the size cap. */
export async function attachmentsFromUris(uris: readonly string[]): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const raw of uris) {
    try {
      const uri = vscode.Uri.parse(raw);
      if (uri.scheme !== "file") continue;
      const stat = await Promise.resolve(vscode.workspace.fs.stat(uri)).catch(() => undefined);
      if (!stat) continue;
      const name = path.basename(uri.fsPath);
      const isDir = stat.type === vscode.FileType.Directory;
      if (!isDir && imageMimeType(name)) {
        const error = attachmentSizeError(stat.size, true);
        out.push(error ? { uri: uri.toString(), name, kind: "rejected", error } : attachmentFromBytes(uri.toString(), name, await vscode.workspace.fs.readFile(uri)));
      } else {
        out.push({ uri: uri.toString(), name, kind: isDir ? "folder" : "file" });
      }
    } catch {
      /* not a URI */
    }
  }
  return out;
}

export async function pickAttachments(): Promise<Attachment[]> {
  const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true, openLabel: "Attach" });
  return picked ? attachmentsFromUris(picked.map((u) => u.toString())) : [];
}

/** Open `raw` (absolute, relative to a root, or with a `:line[:col]` / `#Lline` suffix). */
export async function openFile(raw: string, roots: string[], line?: number | null, column?: number | null): Promise<void> {
  const ref = parseFileRef(raw);
  const uri = await resolveFileRef(ref.path, roots).catch(() => undefined);
  if (!uri) {
    void vscode.window.showWarningMessage(`Could not find ${ref.path}`);
    return;
  }
  const ln = line ?? ref.line;
  const col = column ?? ref.column;
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: true });
  if (ln != null && ln > 0) {
    const pos = new vscode.Position(Math.min(ln, doc.lineCount) - 1, Math.max(0, (col ?? 1) - 1));
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }
}

/** A diff between two texts; the right side is the file on disk when it exists. */
export async function openTextDiff(store: DiffContentStore, file: string, oldText: string | null | undefined, newText: string, title?: string): Promise<void> {
  const name = path.basename(file);
  const left = store.uri(name, oldText ?? "");
  const onDisk = await Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.file(file))).then(
    () => true,
    () => false,
  );
  const right = onDisk ? vscode.Uri.file(file) : store.uri(`new-${name}`, newText);
  await vscode.commands.executeCommand("vscode.diff", left, right, title ?? `${name} (proposed changes)`, { preview: true });
}

interface GitRepo {
  rootUri: { fsPath: string };
  state: { HEAD?: { name?: string }; onDidChange?: (fn: () => void) => vscode.Disposable };
}

/**
 * Workspace folders and the branch of the first one. The git extension is
 * read only when it is already active, so this never activates it.
 */
export class WorkspaceWatch implements vscode.Disposable {
  private sub: vscode.Disposable | undefined;
  private repoKey: string | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly changed: (w: WorkspaceInfo | null) => void) {
    this.subs.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.changed(this.read())));
  }

  read(): WorkspaceInfo | null {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({ name: f.name, path: f.uri.fsPath }));
    if (!folders.length) return null;
    const ws: WorkspaceInfo = { folders };
    try {
      const ext = vscode.extensions.getExtension<{ getAPI(v: 1): { repositories: GitRepo[] } }>("vscode.git");
      const api = ext?.isActive ? ext.exports.getAPI(1) : undefined;
      const first = folders[0].path.toLowerCase();
      const repo = api?.repositories.find((r) => first.startsWith(r.rootUri.fsPath.toLowerCase()));
      if (repo?.state.HEAD?.name) ws.branch = repo.state.HEAD.name;
      const key = repo?.rootUri.fsPath;
      if (key !== this.repoKey) {
        this.sub?.dispose();
        this.repoKey = key;
        this.sub = repo?.state.onDidChange?.(() => this.changed(this.read()));
      }
    } catch {
      /* git extension missing */
    }
    return ws;
  }

  dispose(): void {
    this.sub?.dispose();
    for (const s of this.subs.splice(0)) s.dispose();
  }
}

/** Editor, explorer, terminal and SCM "Add to chat" commands. */
export function registerAddToChat(deliver: (atts: Attachment[]) => Promise<void>): vscode.Disposable[] {
  const files = async (uris: vscode.Uri[]) => deliver(await attachmentsFromUris(uris.map((u) => u.toString())));
  return [
    vscode.commands.registerCommand("shipwreck.addSelectionToChat", async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.uri.scheme !== "file") return;
      if (!ed.selection.isEmpty) await deliver([selectionAttachment(ed.document, ed.selection)]);
      else await files([ed.document.uri]);
    }),
    vscode.commands.registerCommand("shipwreck.addSymbolToChat", async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      const att = await enclosingSymbolAttachment(ed).catch(() => undefined);
      if (att) await deliver([att]);
      else void vscode.window.showInformationMessage("No enclosing symbol at the cursor.");
    }),
    vscode.commands.registerCommand("shipwreck.addFileToChat", async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target) await files([target]);
    }),
    vscode.commands.registerCommand("shipwreck.addToChat", async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
      await files(uris?.length ? uris : uri ? [uri] : []);
    }),
    vscode.commands.registerCommand("shipwreck.addTerminalSelectionToChat", async () => {
      const text = await terminalSelection();
      if (text) await deliver([{ uri: "terminal:///selection", name: "Terminal selection", kind: "terminal", text }]);
    }),
  ];
}
