import * as vscode from "vscode";
import type { FixRequest } from "./protocol";

/** Secondary-sidebar containers landed in 1.106; older hosts get the activity bar. */
export function supportsSecondarySidebar(): boolean {
  const m = /^(\d+)\.(\d+)/.exec(vscode.version);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 1 || (major === 1 && minor >= 106);
}

/**
 * The active terminal's selection. Read from `Terminal.selection` where the
 * editor has it, so the user's clipboard is left alone; older editors fall
 * back to copying through the clipboard and restoring it.
 */
export async function terminalSelection(): Promise<string> {
  const terminal = vscode.window.activeTerminal as (vscode.Terminal & { selection?: string }) | undefined;
  if (terminal && "selection" in terminal) return terminal.selection ?? "";
  let prev = "";
  let text = "";
  try {
    prev = await vscode.env.clipboard.readText();
  } catch {
    /* no clipboard */
  }
  await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
  try {
    text = await vscode.env.clipboard.readText();
  } catch {
    /* no clipboard */
  }
  try {
    await vscode.env.clipboard.writeText(prev);
  } catch {
    /* restore best-effort */
  }
  return text;
}

/* ================= "Fix with agent" ================= */

const SEVERITY_NAME = ["error", "warning", "info", "hint"] as const;

/** A FixRequest covering the range and every diagnostic's lines (1-based). */
export function fixRequest(uri: vscode.Uri, range: vscode.Range, diagnostics: readonly vscode.Diagnostic[]): FixRequest {
  let start = range.start.line;
  let end = range.end.line;
  for (const d of diagnostics) {
    start = Math.min(start, d.range.start.line);
    end = Math.max(end, d.range.end.line);
  }
  return {
    uri: uri.toString(),
    range: { startLine: start + 1, endLine: end + 1 },
    diagnostics: diagnostics.map((d) => {
      const code = typeof d.code === "object" ? d.code.value : d.code;
      return {
        severity: SEVERITY_NAME[d.severity] ?? "error",
        message: d.message,
        ...(d.source ? { source: d.source } : {}),
        ...(code != null && code !== "" ? { code: String(code) } : {}),
      };
    }),
  };
}

/** A quick fix on errors and warnings that runs `shipwreck.fixWithAgent` with a FixRequest. */
export class FixWithAgentActions implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] };

  constructor(private readonly title: () => string = () => "Fix with Agent") {}

  provideCodeActions(document: vscode.TextDocument, range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
    const diags = context.diagnostics.filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning);
    if (!diags.length) return [];
    const title = this.title();
    const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
    action.diagnostics = diags;
    action.command = { title, command: "shipwreck.fixWithAgent", arguments: [fixRequest(document.uri, range, diags)] };
    return [action];
  }
}

/** "Implement with <agent>" above TODO and FIXME comments (`shipwreck.todoCodeLens`). */
export class TodoCodeLens implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly sub = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("shipwreck.todoCodeLens")) this.emitter.fire();
  });

  constructor(private readonly agentName: () => string) {}

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!vscode.workspace.getConfiguration("shipwreck").get<boolean>("todoCodeLens", false)) return [];
    const agent = this.agentName();
    return todoCommentLines(document.getText()).map(
      ({ line, character, text }) =>
        new vscode.CodeLens(new vscode.Range(line, character, line, character), {
          title: `$(wand) Implement with ${agent}`,
          command: "shipwreck.implementTodo",
          arguments: [document.uri, line, text],
        }),
    );
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}

/** Starts of a line comment, or a line inside a block comment, in common languages. */
const COMMENT_START = /(^|\s)(\/\/|#|--|;|%|<!--|\/\*)|^(\s*)\*/;

/**
 * TODO and FIXME markers that sit in comments: the marker must follow a
 * comment start on its line, outside string quotes. One pass, at most `max`.
 */
export function todoCommentLines(text: string, max = 200): { line: number; character: number; text: string }[] {
  const out: { line: number; character: number; text: string }[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const line = lines[i];
    const m = /\b(TODO|FIXME)\b/.exec(line);
    if (!m) continue;
    const before = line.slice(0, m.index);
    const c = COMMENT_START.exec(before);
    if (!c) continue;
    // A comment marker inside an open string ("a // b TODO") does not count.
    const lead = before.slice(0, c.index + (c[1] ?? c[3] ?? "").length);
    const quotes = (lead.match(/"/g)?.length ?? 0) + (lead.match(/`/g)?.length ?? 0);
    if (quotes % 2 === 1) continue;
    out.push({ line: i, character: m.index, text: line.trim() });
  }
  return out;
}

/* ================= status bar ================= */
