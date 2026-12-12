/**
 * `shipwreck.exportMarkdown`: the whole thread as a Markdown document.
 */

import * as vscode from "vscode";
import type { Entry } from "../protocol";
import { buildTranscript } from "../engine/handoffInput";

export function threadMarkdown(title: string, entries: readonly Entry[], agentName: (id: string) => string, firstAgentId?: string): string {
  const body = buildTranscript(entries, { agentName, firstAgentId });
  return `# ${title.replace(/\n/g, " ")}\n\n${body}\n`;
}

/** Open the export as an unsaved Markdown document, so the user picks where it goes. */
export async function exportThread(title: string, entries: readonly Entry[], agentName: (id: string) => string, firstAgentId?: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: threadMarkdown(title, entries, agentName, firstAgentId) });
  await vscode.window.showTextDocument(doc, { preview: false });
}
