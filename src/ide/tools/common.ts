/**
 * Shared plumbing for the IDE tools: argument parsing, path resolution
 * against every workspace root, and reads that prefer the editor's unsaved
 * buffer and otherwise go straight to disk (never `openTextDocument`, which
 * would load a text model and wake language servers for every file).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ChangeTrackerPort } from "../../protocol";
import { inWorkspace, samePath } from "../../paths";
import { ToolError } from "../protocol";

export { ToolError };

/** What the tools need from the rest of Shipwreck. */
export interface ToolDeps {
  /** Attribution for edits the agent makes through the tools. */
  changes?: Pick<ChangeTrackerPort, "touch" | "beforeWrite">;
}

export const MAX_LINES = 300;
export const MAX_TEXT = 20_000;

export type Args = Record<string, unknown>;

export function str(args: Args, key: string, required: true): string;
export function str(args: Args, key: string, required?: false): string | undefined;
export function str(args: Args, key: string, required = false): string | undefined {
  const v = args[key];
  if (v == null || v === "") {
    if (required) throw new ToolError(`"${key}" is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new ToolError(`"${key}" must be a string`);
  return v;
}

/** Like `str` but keeps an empty string (replacement text may be empty). */
export function text(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v == null) return undefined;
  if (typeof v !== "string") throw new ToolError(`"${key}" must be a string`);
  return v;
}

export function int(args: Args, key: string, required: true): number;
export function int(args: Args, key: string, required?: false): number | undefined;
export function int(args: Args, key: string, required = false): number | undefined {
  const v = args[key];
  if (v == null) {
    if (required) throw new ToolError(`"${key}" is required`);
    return undefined;
  }
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new ToolError(`"${key}" must be a positive integer`);
  return n;
}

export function bool(args: Args, key: string): boolean | undefined {
  const v = args[key];
  if (v == null) return undefined;
  if (typeof v !== "boolean") throw new ToolError(`"${key}" must be true or false`);
  return v;
}

const fileRoots = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");

const exists = (p: string) =>
  fs.promises.stat(p).then(
    () => true,
    () => false,
  );

/** The open document for `uri`, if any (case-insensitive on Windows and macOS). */
export function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(
    (d) => d.uri.toString() === uri.toString() || (d.uri.scheme === "file" && uri.scheme === "file" && samePath(d.uri.fsPath, uri.fsPath)),
  );
}

/**
 * A path from the agent → a file URI inside the workspace (or an open
 * editor). Relative paths are tried against every workspace root, and a
 * leading root name ("api/src/x.ts" in a root called "api") picks that root.
 * `create`: the file may not exist yet.
 */
export async function resolveUri(p: string, o: { create?: boolean } = {}): Promise<vscode.Uri> {
  let uri: vscode.Uri;
  if (/^file:\/\//i.test(p)) uri = vscode.Uri.parse(p);
  else if (path.isAbsolute(p)) uri = vscode.Uri.file(p);
  else {
    const roots = fileRoots();
    if (!roots.length) throw new ToolError(`Relative path "${p}" needs an open workspace folder`);
    const clean = p.replace(/^\.[\\/]/, "");
    const [head, ...rest] = clean.split(/[\\/]/);
    const named = rest.length ? roots.filter((r) => r.name === head).map((r) => path.join(r.uri.fsPath, ...rest)) : [];
    const candidates = [...named, ...roots.map((r) => path.join(r.uri.fsPath, clean))];
    const found = (await Promise.all(candidates.map(async (c) => ((await exists(c)) ? c : undefined)))).find(Boolean);
    if (!found && !o.create) {
      throw new ToolError(`"${p}" was not found in any workspace folder (${roots.map((r) => r.name).join(", ")})`);
    }
    uri = vscode.Uri.file(found ?? candidates[0]);
  }
  if (uri.scheme !== "file" || !(inWorkspace(uri.fsPath) || openDocument(uri))) {
    throw new ToolError(`"${p}" is outside the workspace folders and open editors`);
  }
  return uri;
}

export function rel(uri: vscode.Uri): string {
  return uri.scheme === "file" ? vscode.workspace.asRelativePath(uri, (vscode.workspace.workspaceFolders?.length ?? 0) > 1) : uri.toString();
}

export function cap(lines: string[], what: string): string {
  if (lines.length <= MAX_LINES) return lines.join("\n");
  return [...lines.slice(0, MAX_LINES), `… ${lines.length - MAX_LINES} more ${what} omitted`].join("\n");
}

/** The file's text as the user sees it: the unsaved buffer when open, else disk. */
export async function readText(uri: vscode.Uri): Promise<{ text: string; doc?: vscode.TextDocument }> {
  const doc = openDocument(uri);
  if (doc) return { text: doc.getText(), doc };
  try {
    const raw = await fs.promises.readFile(uri.fsPath, "utf8");
    return { text: raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new ToolError(code === "ENOENT" ? `${rel(uri)} does not exist` : `Cannot read ${rel(uri)}: ${(e as Error).message}`);
  }
}

/** Line reads for many locations: one read per file, all files in parallel. */
export class LineReader {
  private readonly files = new Map<string, Promise<string[] | undefined>>();

  line(uri: vscode.Uri, line: number): Promise<string> {
    const key = uri.toString();
    let lines = this.files.get(key);
    if (!lines) {
      lines = readText(uri).then(
        (r) => splitLines(r.text),
        () => undefined,
      );
      this.files.set(key, lines);
    }
    return lines.then((l) => l?.[line]?.trim() ?? "");
  }
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** 0-based line/character of a UTF-16 offset, in one pass. */
export function positionAt(text: string, offset: number): { line: number; character: number } {
  let line = 0;
  let lineStart = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) {
    line++;
    lineStart = i + 1;
  }
  return { line, character: offset - lineStart };
}

/** The smallest span that turns `before` into `after`: common prefix and suffix trimmed. */
export function changedSpan(before: string, after: string): { start: number; endBefore: number; insert: string } {
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let tail = 0;
  while (
    tail < max - start &&
    before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)
  ) {
    tail++;
  }
  return { start, endBefore: before.length - tail, insert: after.slice(start, after.length - tail) };
}

/** A CancellationToken that follows the tool's AbortSignal. */
export function tokenFor(signal: AbortSignal): { token: vscode.CancellationToken; dispose(): void } {
  const cts = new vscode.CancellationTokenSource();
  const cancel = () => cts.cancel();
  if (signal.aborted) cts.cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  return {
    token: cts.token,
    dispose: () => {
      signal.removeEventListener("abort", cancel);
      cts.dispose();
    },
  };
}

/** 1-based line + the symbol's first occurrence on it → a position inside the symbol. */
export async function symbolPosition(args: Args): Promise<{ uri: vscode.Uri; pos: vscode.Position }> {
  const uri = await resolveUri(str(args, "path", true));
  const line = int(args, "line", true);
  const symbol = str(args, "symbol", true);
  const lines = splitLines((await readText(uri)).text);
  if (line > lines.length) throw new ToolError(`Line ${line} is past the end (${lines.length} lines)`);
  const lineText = lines[line - 1];
  const re = new RegExp(`(?<![\\w$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
  const m = re.exec(lineText) ?? (lineText.includes(symbol) ? { index: lineText.indexOf(symbol) } : null);
  if (!m) throw new ToolError(`"${symbol}" is not on line ${line}`);
  return { uri, pos: new vscode.Position(line - 1, m.index + Math.floor(symbol.length / 2)) };
}

/**
 * Applies a WorkspaceEdit the agent asked for, so it lands on the editor's
 * undo stack, then saves the files that had no unsaved changes before (a
 * buffer the user was editing is left for them to save). Every touched
 * path is reported to change tracking first.
 */
export async function applyAndSave(
  edit: vscode.WorkspaceEdit,
  uris: vscode.Uri[],
  session: string,
  deps: ToolDeps,
): Promise<void> {
  const paths = uris.filter((u) => u.scheme === "file").map((u) => u.fsPath);
  const changes = deps.changes;
  if (changes && paths.length) {
    changes.touch(session, paths);
    await Promise.all(paths.map((p) => changes.beforeWrite(session, p)));
  }
  const wasDirty = new Set(uris.filter((u) => openDocument(u)?.isDirty).map((u) => u.toString()));
  if (!(await vscode.workspace.applyEdit(edit))) throw new ToolError("The editor refused the edit (the file may be read-only or changed meanwhile)");
  await Promise.all(uris.filter((u) => !wasDirty.has(u.toString())).map((u) => vscode.workspace.save(u)));
}
