/**
 * Reading and editing through the editor. Under ACP v2 the client has no
 * file system methods, so these tools are how an agent sees unsaved buffers
 * and how its edits land on the editor's undo stack.
 */
import * as vscode from "vscode";
import type { McpTool } from "../protocol";
import {
  type Args,
  type ToolDeps,
  MAX_LINES,
  ToolError,
  applyAndSave,
  bool,
  changedSpan,
  int,
  positionAt,
  readText,
  rel,
  resolveUri,
  splitLines,
  str,
  symbolPosition,
  text,
} from "./common";
import { symbolArgs } from "./navigation";

const pathArg = { type: "string", description: "File path: absolute, or relative to a workspace root" };
const MAX_READ_LINES = 2000;

/** Applies `oldText → newText` replacements in order; each must match exactly once unless `replaceAll`. */
export function applyReplacements(source: string, edits: { oldText: string; newText: string; replaceAll?: boolean }[]): string {
  let out = source;
  edits.forEach((e, i) => {
    if (!e.oldText) throw new ToolError(`edits[${i}].oldText is empty; use "content" to write a whole file`);
    const first = out.indexOf(e.oldText);
    if (first < 0) throw new ToolError(`edits[${i}].oldText was not found (it must match the current text exactly, including whitespace)`);
    if (e.replaceAll) {
      out = out.split(e.oldText).join(e.newText);
      return;
    }
    if (out.indexOf(e.oldText, first + 1) >= 0) {
      throw new ToolError(`edits[${i}].oldText matches more than once; include more surrounding text or set replaceAll`);
    }
    out = out.slice(0, first) + e.newText + out.slice(first + e.oldText.length);
  });
  return out;
}

function parseEdits(args: Args): { oldText: string; newText: string; replaceAll?: boolean }[] | undefined {
  const raw = args.edits;
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || !raw.length) throw new ToolError(`"edits" must be a non-empty array`);
  return raw.map((e: unknown, i) => {
    if (typeof e !== "object" || e === null) throw new ToolError(`edits[${i}] must be an object`);
    const a = e as Args;
    const oldText = text(a, "oldText");
    const newText = text(a, "newText");
    if (oldText === undefined || newText === undefined) throw new ToolError(`edits[${i}] needs "oldText" and "newText"`);
    return { oldText, newText, replaceAll: bool(a, "replaceAll") };
  });
}

interface CachedActions {
  uri: vscode.Uri;
  actions: (vscode.CodeAction | vscode.Command)[];
}

const isCommand = (a: vscode.CodeAction | vscode.Command): a is vscode.Command => typeof (a as vscode.Command).command === "string";

/** Every file a WorkspaceEdit changes. */
function editedUris(edit: vscode.WorkspaceEdit): vscode.Uri[] {
  return edit.entries().map(([uri]) => uri);
}

export function editTools(deps: ToolDeps): McpTool[] {
  /** The last `code_actions` answer per session, for `apply_code_action`. */
  const lastActions = new Map<string, CachedActions>();

  return [
    {
      name: "read_file",
      description:
        "Read a file as the user sees it in the editor, including unsaved changes. Returns numbered lines. " +
        `Use line and limit for long files (at most ${MAX_READ_LINES} lines per call).`,
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          path: pathArg,
          line: { type: "integer", description: "1-based first line (default 1)" },
          limit: { type: "integer", description: `Number of lines (default and maximum ${MAX_READ_LINES})` },
        },
        required: ["path"],
      },
      async run(args: Args) {
        const uri = await resolveUri(str(args, "path", true));
        const { text: body, doc } = await readText(uri);
        const lines = splitLines(body);
        const from = int(args, "line") ?? 1;
        const count = Math.min(int(args, "limit") ?? MAX_READ_LINES, MAX_READ_LINES);
        if (from > lines.length) return `${rel(uri)} has ${lines.length} lines.`;
        const slice = lines.slice(from - 1, from - 1 + count);
        const width = String(from + slice.length - 1).length;
        const numbered = slice.map((l, i) => `${String(from + i).padStart(width)}\t${l}`).join("\n");
        const rest = lines.length - (from - 1 + slice.length);
        const header = doc?.isDirty ? `${rel(uri)} (unsaved changes shown)\n` : "";
        return `${header}${numbered}${rest > 0 ? `\n… ${rest} more lines; continue with line ${from + slice.length}` : ""}`;
      },
    },
    {
      name: "apply_edit",
      description:
        "Edit a file through the editor, so the change shows in open editors, can be undone with Ctrl+Z and is " +
        "attributed to this session. Either replace exact text (edits: [{oldText, newText}], each oldText must match " +
        "once unless replaceAll) or write the whole file (content), which also creates new files. " +
        "Files without unsaved user changes are saved afterwards.",
      annotations: { destructiveHint: true },
      inputSchema: {
        type: "object",
        properties: {
          path: pathArg,
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                oldText: { type: "string", description: "Exact current text to replace" },
                newText: { type: "string", description: "Replacement text" },
                replaceAll: { type: "boolean", description: "Replace every occurrence (default false)" },
              },
              required: ["oldText", "newText"],
            },
          },
          content: { type: "string", description: "The whole new file content (instead of edits)" },
        },
        required: ["path"],
      },
      async run(args: Args, ctx) {
        const edits = parseEdits(args);
        const content = text(args, "content");
        if ((edits === undefined) === (content === undefined)) throw new ToolError(`Give either "edits" or "content"`);
        const uri = await resolveUri(str(args, "path", true), { create: content !== undefined });
        let before: string | undefined;
        try {
          before = (await readText(uri)).text;
        } catch (e) {
          if (content === undefined) throw e;
        }
        const after = content ?? applyReplacements(before ?? "", edits ?? []);
        const edit = new vscode.WorkspaceEdit();
        if (before === undefined) {
          edit.createFile(uri, { ignoreIfExists: false, contents: new TextEncoder().encode(after) });
        } else {
          if (before === after) return `No change: ${rel(uri)} already has that content.`;
          const span = changedSpan(before, after);
          const a = positionAt(before, span.start);
          const b = positionAt(before, span.endBefore);
          edit.replace(uri, new vscode.Range(a.line, a.character, b.line, b.character), span.insert);
        }
        await applyAndSave(edit, [uri], ctx.session, deps);
        const lines = splitLines(after).length;
        return before === undefined ? `Created ${rel(uri)} (${lines} lines).` : `Edited ${rel(uri)} (${lines} lines now).`;
      },
    },
    {
      name: "rename_symbol",
      description: "Rename a symbol everywhere it is used, with the language server's rename refactoring.",
      annotations: { destructiveHint: true },
      inputSchema: {
        ...symbolArgs,
        properties: { ...symbolArgs.properties, newName: { type: "string", description: "The new name" } },
        required: [...symbolArgs.required, "newName"],
      },
      async run(args: Args, ctx) {
        const newName = str(args, "newName", true);
        const { uri, pos } = await symbolPosition(args);
        const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
          "vscode.executeDocumentRenameProvider",
          uri,
          pos,
          newName,
        );
        const uris = edit ? editedUris(edit) : [];
        if (!edit || !uris.length) throw new ToolError("The language server cannot rename this symbol.");
        await applyAndSave(edit, uris, ctx.session, deps);
        const counts = edit.entries().map(([u, e]) => `${rel(u)} (${e.length})`);
        return `Renamed to ${newName} in ${uris.length} file(s):\n${counts.slice(0, MAX_LINES).join("\n")}`;
      },
    },
    {
      name: "format_document",
      description: "Format a file with the formatter configured in the editor.",
      inputSchema: { type: "object", properties: { path: pathArg }, required: ["path"] },
      async run(args: Args, ctx) {
        const uri = await resolveUri(str(args, "path", true));
        const config = vscode.workspace.getConfiguration("editor", uri);
        const edits = await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>("vscode.executeFormatDocumentProvider", uri, {
          tabSize: config.get<number>("tabSize", 4),
          insertSpaces: config.get<boolean>("insertSpaces", true),
        });
        if (!edits?.length) return `${rel(uri)} is already formatted (or no formatter is available for it).`;
        const edit = new vscode.WorkspaceEdit();
        edit.set(uri, edits);
        await applyAndSave(edit, [uri], ctx.session, deps);
        return `Formatted ${rel(uri)} (${edits.length} edit(s)).`;
      },
    },
    {
      name: "code_actions",
      description:
        "Quick fixes and refactorings the editor offers for a line range (for example the fixes for a diagnostic). " +
        "Returns numbered actions; run one with apply_code_action.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          path: pathArg,
          line: { type: "integer", description: "1-based first line" },
          endLine: { type: "integer", description: "1-based last line (default: line)" },
        },
        required: ["path", "line"],
      },
      async run(args: Args, ctx) {
        const uri = await resolveUri(str(args, "path", true));
        const line = int(args, "line", true);
        const end = Math.max(line, int(args, "endLine") ?? line);
        const range = new vscode.Range(line - 1, 0, end - 1, Number.MAX_SAFE_INTEGER);
        const actions =
          (await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[] | undefined>(
            "vscode.executeCodeActionProvider",
            uri,
            range,
            undefined,
            50,
          )) ?? [];
        const usable = actions.filter((a) => isCommand(a) || !a.disabled);
        lastActions.set(ctx.session, { uri, actions: usable });
        if (!usable.length) return `No code actions for ${rel(uri)}:${line}${end > line ? `-${end}` : ""}.`;
        return usable
          .map((a, i) => {
            const kind = isCommand(a) ? "command" : (a.kind?.value ?? "action");
            const preferred = !isCommand(a) && a.isPreferred ? " (preferred)" : "";
            return `${i + 1}. [${kind}] ${a.title}${preferred}`;
          })
          .join("\n");
      },
    },
    {
      name: "apply_code_action",
      description: "Run one of the actions the last code_actions call listed, by its number.",
      annotations: { destructiveHint: true },
      inputSchema: {
        type: "object",
        properties: { index: { type: "integer", description: "The action's number from code_actions" } },
        required: ["index"],
      },
      async run(args: Args, ctx) {
        const index = int(args, "index", true);
        const cached = lastActions.get(ctx.session);
        const action = cached?.actions[index - 1];
        if (!cached || !action) throw new ToolError("No such action; call code_actions first and use one of its numbers.");
        if (isCommand(action)) {
          await vscode.commands.executeCommand(action.command, ...(action.arguments ?? []));
          return `Ran "${action.title}".`;
        }
        if (action.edit) await applyAndSave(action.edit, editedUris(action.edit), ctx.session, deps);
        if (action.command) await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments ?? []));
        lastActions.delete(ctx.session);
        return `Applied "${action.title}"${action.edit ? ` to ${editedUris(action.edit).map(rel).join(", ")}` : ""}.`;
      },
    },
  ];
}
