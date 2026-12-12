/** Read-only editor context and language-server navigation. */
import * as vscode from "vscode";
import type { McpTool } from "../protocol";
import { type Args, LineReader, MAX_LINES, MAX_TEXT, cap, int, rel, resolveUri, str, symbolPosition } from "./common";

const SEVERITY = ["error", "warning", "info", "hint"];
const readOnly = { readOnlyHint: true } as const;

const pathArg = { type: "string", description: "File path: absolute, or relative to a workspace root" };

export const symbolArgs = {
  type: "object",
  properties: {
    path: pathArg,
    line: { type: "integer", description: "1-based line where the symbol appears" },
    symbol: { type: "string", description: "The identifier on that line" },
  },
  required: ["path", "line", "symbol"],
};

async function formatLocations(locs: (vscode.Location | vscode.LocationLink)[]): Promise<string[]> {
  const reader = new LineReader();
  const shown = locs.slice(0, MAX_LINES);
  const out = await Promise.all(
    shown.map(async (l, i) => {
      const uri = "targetUri" in l ? l.targetUri : l.uri;
      const range = "targetUri" in l ? (l.targetSelectionRange ?? l.targetRange) : l.range;
      const snippet = i < 50 ? await reader.line(uri, range.start.line) : "";
      return `${rel(uri)}:${range.start.line + 1}:${range.start.character + 1}${snippet ? `  ${snippet}` : ""}`;
    }),
  );
  if (locs.length > MAX_LINES) out.push(`… ${locs.length - MAX_LINES} more omitted`);
  return out;
}

function symbolKind(k: vscode.SymbolKind): string {
  return (vscode.SymbolKind as unknown as Record<number, string>)[k]?.toLowerCase() ?? String(k);
}

function hoverText(h: vscode.Hover): string {
  return h.contents
    .map((c) => (typeof c === "string" ? c : "value" in c ? c.value : ""))
    .filter(Boolean)
    .join("\n\n");
}

export function navigationTools(): McpTool[] {
  return [
    {
      name: "get_diagnostics",
      description:
        "Errors and warnings the editor's language servers currently report (type errors, lint). " +
        "Faster than running a build. Omit path for the whole workspace.",
      annotations: readOnly,
      inputSchema: {
        type: "object",
        properties: {
          path: { ...pathArg, description: "Limit to one file" },
          severity: { type: "string", enum: ["error", "warning", "all"], description: "Lowest severity to include (default: warning)" },
        },
      },
      async run(args: Args) {
        const p = str(args, "path");
        const sev = str(args, "severity") ?? "warning";
        const max = sev === "error" ? 0 : sev === "warning" ? 1 : 3;
        const entries: [vscode.Uri, readonly vscode.Diagnostic[]][] = p
          ? await resolveUri(p).then((u) => [[u, vscode.languages.getDiagnostics(u)]])
          : vscode.languages.getDiagnostics();
        const lines: string[] = [];
        for (const [uri, diags] of entries) {
          for (const d of diags) {
            if (d.severity > max) continue;
            const code = typeof d.code === "object" ? d.code.value : d.code;
            const src = [d.source, code].filter((x) => x != null && x !== "").join(" ");
            lines.push(
              `${rel(uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${SEVERITY[d.severity]}${src ? ` [${src}]` : ""} ${d.message.replace(/\s*\n\s*/g, " ")}`,
            );
          }
        }
        return lines.length ? cap(lines, "diagnostics") : p ? `No problems in ${p}.` : "No problems in the workspace.";
      },
    },
    {
      name: "get_open_editors",
      description: "Files open in the editor, with which one is active and which have unsaved changes.",
      annotations: readOnly,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const lines: string[] = [];
        for (const group of vscode.window.tabGroups.all) {
          for (const tab of group.tabs) {
            const input = tab.input;
            const uri =
              input instanceof vscode.TabInputText ? input.uri : input instanceof vscode.TabInputTextDiff ? input.modified : undefined;
            if (!uri) continue;
            const flags = [
              tab.isActive && group.isActive ? "active" : "",
              tab.isDirty ? "unsaved" : "",
              input instanceof vscode.TabInputTextDiff ? "diff" : "",
            ].filter(Boolean);
            lines.push(`${rel(uri)}${flags.length ? ` (${flags.join(", ")})` : ""}`);
          }
        }
        return lines.length ? cap(lines, "editors") : "No files are open.";
      },
    },
    {
      name: "get_selection",
      description: "The active editor's file, cursor position and selected text.",
      annotations: readOnly,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const ed = vscode.window.activeTextEditor;
        if (!ed) return "No active editor.";
        const s = ed.selection;
        const where = `${rel(ed.document.uri)} (${ed.document.languageId})`;
        if (s.isEmpty) {
          const line = ed.document.lineAt(s.active.line).text;
          return `${where}\nCursor at ${s.active.line + 1}:${s.active.character + 1}, nothing selected.\nLine: ${line}`;
        }
        let text = ed.document.getText(s);
        if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… selection truncated`;
        return `${where}\nSelected ${s.start.line + 1}:${s.start.character + 1}-${s.end.line + 1}:${s.end.character + 1}:\n${text}`;
      },
    },
    {
      name: "get_workspace_folders",
      description: "Root folders open in the editor. Relative paths in other tools are resolved against each of them.",
      annotations: readOnly,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const folders = vscode.workspace.workspaceFolders ?? [];
        return folders.length ? folders.map((f) => `${f.name}: ${f.uri.fsPath}`).join("\n") : "No folder is open.";
      },
    },
    {
      name: "open_file",
      description: "Show a file to the user in the editor, optionally highlighting a line range.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathArg,
          line: { type: "integer", description: "1-based first line to reveal" },
          endLine: { type: "integer", description: "1-based last line to select" },
        },
        required: ["path"],
      },
      async run(args: Args) {
        const uri = await resolveUri(str(args, "path", true));
        const line = int(args, "line");
        const end = int(args, "endLine") ?? line;
        const ed = await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true });
        if (line) {
          const doc = ed.document;
          const a = new vscode.Position(Math.min(line, doc.lineCount) - 1, 0);
          const bLine = Math.min(end ?? line, doc.lineCount) - 1;
          const b = new vscode.Position(bLine, doc.lineAt(bLine).text.length);
          ed.selection = new vscode.Selection(a, end && end !== line ? b : a);
          ed.revealRange(new vscode.Range(a, b), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        return `Opened ${rel(uri)}${line ? ` at line ${line}` : ""}.`;
      },
    },
    {
      name: "find_definition",
      description: "Where a symbol is defined, using the editor's language server.",
      annotations: readOnly,
      inputSchema: symbolArgs,
      async run(args: Args) {
        const { uri, pos } = await symbolPosition(args);
        const locs = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
          "vscode.executeDefinitionProvider",
          uri,
          pos,
        );
        return locs?.length ? (await formatLocations(locs)).join("\n") : "No definition found.";
      },
    },
    {
      name: "find_references",
      description: "Every reference to a symbol across the workspace, using the editor's language server.",
      annotations: readOnly,
      inputSchema: symbolArgs,
      async run(args: Args) {
        const { uri, pos } = await symbolPosition(args);
        const locs = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", uri, pos);
        return locs?.length ? (await formatLocations(locs)).join("\n") : "No references found.";
      },
    },
    {
      name: "get_hover",
      description: "Type signature and docs for a symbol, as the editor shows on hover.",
      annotations: readOnly,
      inputSchema: symbolArgs,
      async run(args: Args) {
        const { uri, pos } = await symbolPosition(args);
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", uri, pos);
        const text = (hovers ?? []).map(hoverText).filter(Boolean).join("\n\n---\n\n");
        return text ? text.slice(0, MAX_TEXT) : "No hover information.";
      },
    },
    {
      name: "search_symbols",
      description: "Find classes, functions and other symbols by name across the workspace.",
      annotations: readOnly,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", description: "Symbol name or part of it" } },
        required: ["query"],
      },
      async run(args: Args) {
        const q = str(args, "query", true);
        const syms = await vscode.commands.executeCommand<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", q);
        if (!syms?.length) return `No symbols match "${q}".`;
        return cap(
          syms.map(
            (s) =>
              `${symbolKind(s.kind)} ${s.containerName ? `${s.containerName}.` : ""}${s.name}  ${rel(s.location.uri)}:${s.location.range.start.line + 1}`,
          ),
          "symbols",
        );
      },
    },
    {
      name: "get_document_symbols",
      description: "Outline of a file: its classes, functions, methods and their line ranges.",
      annotations: readOnly,
      inputSchema: { type: "object", properties: { path: pathArg }, required: ["path"] },
      async run(args: Args) {
        const uri = await resolveUri(str(args, "path", true));
        const syms = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
          "vscode.executeDocumentSymbolProvider",
          uri,
        );
        if (!syms?.length) return "No symbols found (the file may have no language support).";
        const lines: string[] = [];
        const walk = (list: (vscode.DocumentSymbol | vscode.SymbolInformation)[], depth: number) => {
          for (const s of list) {
            const range = "range" in s ? s.range : s.location.range;
            lines.push(`${"  ".repeat(depth)}${symbolKind(s.kind)} ${s.name}  ${range.start.line + 1}-${range.end.line + 1}`);
            if ("children" in s && s.children?.length) walk(s.children, depth + 1);
          }
        };
        walk(syms, 0);
        return cap(lines, "symbols");
      },
    },
  ];
}
