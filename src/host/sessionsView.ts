/**
 * The Sessions view: every thread of the workspace with what it is doing
 * (working, needs input, done, failed), newest first, pinned on top. Its
 * badge counts the threads waiting for the user.
 */

import * as vscode from "vscode";
import type { ThreadActivity, ThreadMeta } from "../types";

export interface SessionsSource {
  threads(): ThreadMeta[];
  activity(): ThreadActivity[];
  agentName(agentId: string): string;
  /** Changed files still pending review, per thread. */
  pendingChanges(threadId: string): number;
}

type State = ThreadActivity["state"] | "idle";

const ICONS: Record<State, [string, string?]> = {
  running: ["loading~spin"],
  needs_input: ["bell-dot", "notificationsWarningIcon.foreground"],
  done: ["pass", "testing.iconPassed"],
  failed: ["error", "testing.iconFailed"],
  idle: ["comment-discussion"],
};

const LABELS: Record<State, string> = {
  running: "Working",
  needs_input: "Needs input",
  done: "Done",
  failed: "Failed",
  idle: "",
};

export class SessionItem extends vscode.TreeItem {
  constructor(
    readonly thread: ThreadMeta,
    readonly state: State,
    description: string,
  ) {
    super(thread.title, vscode.TreeItemCollapsibleState.None);
    this.id = thread.id;
    this.description = description;
    const [icon, color] = ICONS[state];
    this.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
    this.contextValue = `session${thread.pinned ? ".pinned" : ""}${state === "done" || state === "failed" ? ".finished" : ""}`;
    this.tooltip = `${thread.title}${LABELS[state] ? `\n${LABELS[state]}` : ""}`;
    this.command = { command: "shipwreck.sessions.open", title: "Open", arguments: [this] };
  }
}

/** Order: pinned first, then threads needing input, then the most recently updated. */
export function sessionRows(src: SessionsSource, workspace: string | undefined): { thread: ThreadMeta; state: State; description: string }[] {
  const acts = new Map(src.activity().map((a) => [a.threadId, a]));
  const rank = (s: State) => (s === "needs_input" ? 0 : s === "running" ? 1 : 2);
  return src
    .threads()
    .filter((t) => !t.archived && (!workspace || !t.workspace || t.workspace === workspace))
    .map((thread) => {
      const state: State = acts.get(thread.id)?.state ?? "idle";
      const agent = thread.agents.at(-1);
      const files = src.pendingChanges(thread.id);
      const parts = [agent ? src.agentName(agent) : "", LABELS[state], files ? `${files} changed` : ""].filter(Boolean);
      return { thread, state, description: parts.join(" · ") };
    })
    .sort(
      (a, b) =>
        Number(!!b.thread.pinned) - Number(!!a.thread.pinned) ||
        rank(a.state) - rank(b.state) ||
        b.thread.updatedAt - a.thread.updatedAt,
    );
}

export class SessionsView implements vscode.TreeDataProvider<SessionItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SessionItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly views: vscode.TreeView<SessionItem>[] = [];

  constructor(
    private readonly src: SessionsSource,
    private readonly workspace: () => string | undefined,
  ) {}

  /** Register the tree under each container's view id. */
  register(ids: string[]): vscode.Disposable[] {
    const out: vscode.Disposable[] = [];
    for (const id of ids) {
      const view = vscode.window.createTreeView(id, { treeDataProvider: this });
      this.views.push(view);
      out.push(view);
    }
    this.refresh();
    return out;
  }

  refresh(): void {
    this.emitter.fire(undefined);
    const waiting = this.src.activity().filter((a) => a.state === "needs_input").length;
    for (const v of this.views) {
      v.badge = waiting ? { value: waiting, tooltip: `${waiting} chat${waiting === 1 ? "" : "s"} need${waiting === 1 ? "s" : ""} your input` } : undefined;
    }
  }

  getTreeItem(item: SessionItem): vscode.TreeItem {
    return item;
  }

  getChildren(item?: SessionItem): SessionItem[] {
    if (item) return [];
    return sessionRows(this.src, this.workspace()).map((r) => new SessionItem(r.thread, r.state, r.description));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
