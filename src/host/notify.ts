/**
 * Telling the user about chats they are not looking at: a notification when
 * a hidden chat needs input or finishes (`shipwreck.notifications`), a
 * status bar counter, and the `shipwreck.permissionPending` context key that
 * enables the approve/reject keybindings.
 */

import * as vscode from "vscode";
import type { ThreadActivity } from "../types";

export type NotifyMode = "whenHidden" | "always" | "never";

export interface NotifyDeps {
  mode(): NotifyMode;
  /** Some view shows the thread right now. */
  visible(threadId: string): boolean;
  title(threadId: string): string;
  agentName(agentId: string): string;
  open(threadId: string): void;
  /** The thread the keybindings act on has a card waiting. */
  permissionPending(): boolean;
}

/** Notifications worth showing for an activity change: entering needs_input, done or failed. */
export function notifications(
  prev: ReadonlyMap<string, ThreadActivity["state"]>,
  next: readonly ThreadActivity[],
  mode: NotifyMode,
  visible: (threadId: string) => boolean,
): ThreadActivity[] {
  if (mode === "never") return [];
  return next.filter((a) => {
    if (prev.get(a.threadId) === a.state || a.state === "running") return false;
    return mode === "always" || !visible(a.threadId);
  });
}

export class Notifier implements vscode.Disposable {
  private last = new Map<string, ThreadActivity["state"]>();
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  private pending: boolean | undefined;

  constructor(private readonly d: NotifyDeps) {}

  activity(list: readonly ThreadActivity[]): void {
    for (const a of notifications(this.last, list, this.d.mode(), this.d.visible)) this.show(a);
    this.last = new Map(list.map((a) => [a.threadId, a.state]));
    this.status(list);
    this.cards();
  }

  /** Re-evaluate the keybinding context (focus or cards changed). */
  cards(): void {
    const now = this.d.permissionPending();
    if (now === this.pending) return;
    this.pending = now;
    void vscode.commands.executeCommand("setContext", "shipwreck.permissionPending", now);
  }

  private show(a: ThreadActivity): void {
    const title = this.d.title(a.threadId);
    const agent = this.d.agentName(a.agentId);
    const text =
      a.state === "needs_input"
        ? `${agent} needs your input in "${title}".`
        : a.state === "failed"
          ? `${agent} stopped with an error in "${title}".`
          : `${agent} finished "${title}".`;
    const show = a.state === "failed" ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    void Promise.resolve(show(text, "Open")).then((pick) => {
      if (pick === "Open") this.d.open(a.threadId);
    });
  }

  private status(list: readonly ThreadActivity[]): void {
    const waiting = list.filter((a) => a.state === "needs_input").length;
    const running = list.filter((a) => a.state === "running").length;
    if (!waiting && !running) {
      this.item.hide();
      return;
    }
    this.item.text = waiting ? `$(bell-dot) ${waiting} waiting` : `$(loading~spin) ${running} working`;
    this.item.tooltip = [waiting ? `${waiting} chat(s) need your input` : "", running ? `${running} chat(s) working` : ""].filter(Boolean).join("\n");
    this.item.command = "shipwreck.focusComposer";
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}
