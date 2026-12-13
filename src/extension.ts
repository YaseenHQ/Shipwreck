import * as vscode from "vscode";
import { supportsSecondarySidebar } from "./editorIntegration";
import { createHost, type Host } from "./host/wiring";

let host: Host | undefined;

/**
 * Activation starts nothing: no agent, no request, no file watcher. Agents
 * start when the user picks one, opens a thread or sends; the catalog is
 * fetched when the agent picker opens.
 */
export async function activate(context: vscode.ExtensionContext): Promise<{ testApi?: Host["testApi"] }> {
  // The chat sits in the secondary sidebar where the editor has one (1.106+).
  void vscode.commands.executeCommand("setContext", "shipwreck.noSecondarySidebar", !supportsSecondarySidebar());
  host = await createHost(context);
  context.subscriptions.push({ dispose: () => host?.dispose() });
  return { testApi: host.testApi };
}

/** Stop every agent; VS Code waits for this before the host exits. */
export async function deactivate(): Promise<void> {
  const h = host;
  host = undefined;
  await h?.shutdown();
}
