/**
 * View message dispatch: every message a chat view sends that the hub and
 * controller do not handle themselves, routed to the workbench, the engine,
 * the agents package, change tracking or the editor.
 *
 * Each message is addressed by the view it came from: actions apply to the
 * thread that view shows.
 */

import * as vscode from "vscode";
import type { ChangeTrackerPort, Entry, HostMsg, ViewMsg } from "../protocol";
import type { SessionRegistry } from "../engine/sessions";
import type { DiffContentStore } from "../edits/diffContentStore";
import type { Attachment } from "../types";
import { attachmentsFromUris, mentionSearch, openFile, openTextDiff, pickAttachments, workspaceRoots } from "./editor";
import type { EditorBridge } from "./editorBridge";
import type { ViewContext } from "./viewHub";
import type { Workbench } from "./workbench";

export interface DispatchDeps {
  wb: Workbench;
  registry: SessionRegistry;
  changes?: Pick<ChangeTrackerPort, "review" | "revert" | "keep" | "redo">;
  editor: EditorBridge;
  diffs: DiffContentStore;
  agents: {
    install(agentId: string): Promise<void>;
    uninstall(agentId: string): Promise<void>;
    refresh(): Promise<void>;
    pickerOpened(): void;
  };
  prefs: { get(): Record<string, unknown>; set(values: Record<string, unknown>): PromiseLike<void> };
  /** Send to one view. */
  sendTo(viewId: string, msg: HostMsg): void;
  /** The view moved to a screen (title-bar button state). */
  route(viewId: string, view: string): void;
  /** Show a terminal's output in the editor. */
  revealTerminal(threadId: string, terminalId: string): void;
  /** Publish a global slice after a setting the view changed. */
  refreshThreads(): void;
  log(message: string): void;
}

const changesEntry = (e: Entry | undefined): Extract<Entry, { kind: "changes" }> | undefined => (e?.kind === "changes" ? e : undefined);

export function createDispatcher(d: DispatchDeps): (msg: ViewMsg, from: ViewContext) => Promise<unknown> {
  const thread = (from: ViewContext, msg?: { threadId?: string }): string | undefined => msg?.threadId ?? from.threadId;

  /** The `changes` entries named by `entryIds`, with their turn ids. */
  const turnsOf = (threadId: string, entryIds: readonly string[]) => {
    const t = d.registry.get(threadId);
    const entries = entryIds.map((k) => changesEntry(t?.transcript.get(k))).filter((e): e is NonNullable<typeof e> => !!e);
    return { t, entries, turnIds: entries.map((e) => e.turnId) };
  };

  /** Mark files of the given changes entries as kept or reverted in the transcript. */
  /** Set the files' review state; `from` limits it to files in that state. */
  const markFiles = (
    threadId: string,
    entryIds: readonly string[],
    state: "pending" | "kept" | "reverted",
    only?: string,
    failed: readonly string[] = [],
    from?: "reverted",
  ) => {
    const { t, entries } = turnsOf(threadId, entryIds);
    if (!t) return;
    for (const e of entries) {
      const skip = (f: (typeof e.files)[number]) =>
        (only && f.path !== only) || failed.includes(f.path) || f.attribution === "other" || (from && f.state !== from);
      const files = e.files.map((f) => (skip(f) ? f : { ...f, state }));
      t.publish(t.transcript.patch(e.key, { files }));
    }
  };

  const undo = async (threadId: string, entryIds: readonly string[], only?: string) => {
    if (!d.changes) return;
    const { turnIds } = turnsOf(threadId, entryIds);
    if (!turnIds.length) return;
    const what = only ? `the agent's changes to ${only}` : "the agent's changes from this turn";
    if ((await vscode.window.showWarningMessage(`Undo ${what}?`, { modal: true }, "Undo")) !== "Undo") return;
    let res = await d.changes.revert(threadId, turnIds, { path: only });
    if (res.status === "confirm") {
      const pick = await vscode.window.showWarningMessage(
        `You also edited ${res.editorEdited.join(", ")} during the turn. Undo discards those edits too.`,
        { modal: true },
        "Discard and undo",
      );
      if (pick !== "Discard and undo") return;
      res = await d.changes.revert(threadId, turnIds, { path: only, discardEditorEdits: true });
    }
    if (res.status !== "done") return;
    markFiles(threadId, entryIds, "reverted", only, res.failed.map((f) => f.path));
    if (res.failed.length) void vscode.window.showErrorMessage(`Could not restore ${res.failed.map((f) => `${f.path} (${f.error})`).join(", ")}`);
  };

  const redo = async (threadId: string, entryIds: readonly string[], only?: string) => {
    if (!d.changes?.redo) return;
    const { turnIds } = turnsOf(threadId, entryIds);
    if (!turnIds.length) return;
    const res = await d.changes.redo(threadId, turnIds, only);
    if (res.status !== "done") return;
    markFiles(threadId, entryIds, "pending", only, res.failed.map((f) => f.path), "reverted");
    if (res.failed.length) void vscode.window.showErrorMessage(`Could not put back ${res.failed.map((f) => `${f.path} (${f.error})`).join(", ")}`);
  };

  return async (msg, from) => {
    switch (msg.type) {
      /* ---- sending ---- */
      case "sendPrompt": {
        const res = await d.wb.send(from, msg.text, d.editor.withContext(msg.attachments ?? []));
        if (res.status === "rejected") throw new Error(res.reason);
        d.editor.accepted();
        return res.status === "queued" ? { queued: res.itemId } : undefined;
      }
      case "queue.add": {
        const res = await d.wb.send(from, msg.text, msg.attachments ?? []);
        if (res.status === "rejected") throw new Error(res.reason);
        return undefined;
      }
      case "queue.edit":
        return d.registry.queueEdit(msg.threadId, msg.itemId, msg.text, msg.attachments);
      case "queue.remove":
        return d.registry.queueRemove(msg.threadId, msg.itemId);
      case "queue.sendNow":
        return d.registry.queueSendNow(msg.threadId, msg.itemId);
      case "cancel": {
        const id = thread(from, msg);
        if (id) d.registry.cancel(id);
        return undefined;
      }
      case "tool.cancel":
        return d.registry.cancelTool(msg.threadId, msg.toolCallId);
      case "terminal.cancel":
        return d.registry.cancelTerminal(msg.threadId, msg.terminalId);
      case "subagent.cancel": {
        const b = d.registry.get(msg.threadId)?.binding;
        if (b) b.client.cancel(msg.childSessionId);
        return undefined;
      }
      case "permissionResponse": {
        const id = thread(from, msg);
        return id ? d.registry.answerPermission(id, msg.entryId, msg.optionId) : false;
      }
      case "elicitationResponse": {
        const id = thread(from, msg);
        if (!id) return false;
        return d.registry.answerElicitation(id, msg.entryId, msg.action === "accept" ? { action: "accept", content: msg.content } : { action: msg.action });
      }

      /* ---- context ---- */
      case "selectAgent":
        await d.wb.selectAgent(msg.agentId, from);
        return undefined;
      case "newSession":
        await d.wb.newChat(from);
        return undefined;
      case "openThread":
        await d.wb.openThread(msg.threadId, from);
        return undefined;
      case "openThreadInTab":
        await vscode.commands.executeCommand("shipwreck.openThreadInTab", msg.threadId);
        return undefined;
      case "authenticate":
        await d.wb.authenticate(msg.methodId, from);
        return undefined;
      case "deleteThread":
        await d.wb.deleteThread(msg.threadId, from);
        return undefined;
      case "renameThread":
        d.wb.renameThread(msg.threadId, msg.title);
        return undefined;
      case "setThreadPinned":
        d.wb.updateThread(msg.threadId, { pinned: msg.pinned });
        return undefined;
      case "setThreadArchived":
        d.wb.updateThread(msg.threadId, { archived: msg.archived });
        return undefined;
      case "setThreadsScope":
        await vscode.workspace.getConfiguration("shipwreck").update("threads.scope", msg.scope, vscode.ConfigurationTarget.Global);
        d.refreshThreads();
        return undefined;
      case "listNativeSessions":
        await d.wb.listNativeSessions(msg.all);
        return undefined;
      case "importSession":
        await d.wb.importSession(msg.agentId, msg.sessionId, msg.title, from);
        return undefined;

      /* ---- session options ---- */
      case "setConfigOption": {
        const id = thread(from, msg);
        if (id) await d.registry.setConfigOption(id, msg.configId, msg.value);
        return undefined;
      }
      case "setMode": {
        const id = thread(from, msg);
        const mode = id ? d.registry.get(id)?.configOptions.find((o) => o.category === "mode") : undefined;
        if (id && mode) await d.registry.setConfigOption(id, mode.configId, msg.modeId);
        return undefined;
      }
      case "pickModel":
        await d.wb.pickModel(msg.agentId, msg.value, from);
        return undefined;
      case "probeAgents":
        d.agents.pickerOpened();
        d.registry.refreshModels();
        return undefined;

      /* ---- changes ---- */
      case "reviewChanges":
      case "editsReview": {
        const id = thread(from, msg);
        const ids = msg.type === "reviewChanges" ? [msg.entryId] : msg.entryIds;
        if (id && d.changes) await d.changes.review(id, turnsOf(id, ids).turnIds, msg.path);
        return undefined;
      }
      case "revertChanges":
      case "editsUndo": {
        const id = thread(from, msg);
        if (id) await undo(id, msg.type === "revertChanges" ? [msg.entryId] : msg.entryIds, msg.path);
        return undefined;
      }
      case "redoChanges": {
        const id = thread(from, msg);
        if (id) await redo(id, [msg.entryId], msg.path);
        return undefined;
      }
      case "editsKeep": {
        const id = thread(from, msg);
        if (!id || !d.changes) return undefined;
        await d.changes.keep(id, turnsOf(id, msg.entryIds).turnIds, msg.path);
        markFiles(id, msg.entryIds, "kept", msg.path);
        return undefined;
      }

      /* ---- editor ---- */
      case "openFile": {
        const cwd = (thread(from, msg) && d.registry.get(thread(from, msg)!)?.binding?.cwd) || undefined;
        await openFile(msg.path, [...new Set([cwd, ...workspaceRoots()].filter((r): r is string => !!r))], msg.line, msg.column);
        return undefined;
      }
      case "openDiff":
        await openTextDiff(d.diffs, msg.path, msg.oldText, msg.newText, msg.title);
        return undefined;
      case "revealTerminal": {
        const id = thread(from, msg);
        if (id) d.revealTerminal(id, msg.terminalId);
        return undefined;
      }
      case "gitCheckout":
        await vscode.commands.executeCommand("git.checkout");
        return undefined;
      case "openExternal":
        if (/^https?:\/\//i.test(msg.url)) await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        return undefined;
      case "mentionSearch":
        d.sendTo(from.viewId, { type: "mentions", results: await mentionSearch(msg.query) });
        return undefined;
      case "attachUris":
        await deliverAttachments(d, from, await attachmentsFromUris(msg.uris));
        return undefined;
      case "attach":
        await deliverAttachments(d, from, await pickAttachments());
        return undefined;
      case "watchFiles":
        d.editor.watch(from.viewId, msg.uris);
        return undefined;
      case "setEditorContext":
        d.editor.setEnabled(msg.uri, msg.enabled);
        return undefined;
      case "setPref":
        await d.prefs.set({ ...d.prefs.get(), [msg.key]: msg.value });
        return undefined;
      case "route":
        d.route(from.viewId, msg.view);
        return undefined;

      /* ---- agents ---- */
      case "installAgent":
        await d.agents.install(msg.agentId);
        return undefined;
      case "uninstallAgent":
        await d.agents.uninstall(msg.agentId);
        return undefined;
      case "refreshRegistry":
        await d.agents.refresh();
        return undefined;
      case "browseRegistry":
        d.sendTo(from.viewId, { type: "ui", action: "openCatalog" });
        return undefined;
      case "intent":
        if (vscode.workspace.getConfiguration("shipwreck").get<boolean>("prewarm", true)) d.wb.warm();
        return undefined;
      case "command.run":
        if (!msg.command.startsWith("shipwreck.")) throw new Error(`Not a Shipwreck command: ${msg.command}`);
        await vscode.commands.executeCommand(msg.command, ...(msg.arg === undefined ? [] : [msg.arg]));
        return undefined;

      case "hello":
      case "tx.resync":
      case "tx.page":
      case "blob.get":
        return undefined;
      default: {
        const unknown: never = msg;
        d.log(`unhandled view message ${(unknown as { type: string }).type}`);
        return undefined;
      }
    }
  };
}

async function deliverAttachments(d: DispatchDeps, from: ViewContext, attachments: Attachment[]): Promise<void> {
  if (attachments.length) d.sendTo(from.viewId, { type: "attach", attachments: attachments.map((a) => d.editor.enrich(a)) });
}
