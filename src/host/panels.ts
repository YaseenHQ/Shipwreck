/**
 * The chat webviews: the sidebar view (one per container) and editor
 * panels, each a view of the hub. A panel stays on its thread, so several
 * chats can sit side by side.
 */

import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type { ViewMsg } from "../protocol";
import type { HostController } from "./controller";
import { webviewHtml } from "./html";
import type { ViewKind } from "./viewHub";

export interface PanelDeps {
  controller: HostController;
  extensionUri: vscode.Uri;
  /** Where agent icons are stored (served to the webview). */
  iconsDir: vscode.Uri;
  /** A view became visible or hidden. */
  visibilityChanged(): void;
  /** A webview was created; its `asWebviewUri` serves files to every view. */
  webviewCreated(webview: vscode.Webview): void;
  /** A view closed; `threadId` is the thread it showed. Called after the hub dropped the view. */
  viewClosed?(viewId: string, threadId: string | undefined): void;
}

/** Drop a closed view from the hub, then tell the host which thread it showed. */
function close(d: PanelDeps, viewId: string, subs: vscode.Disposable[]): void {
  for (const s of subs.splice(0)) s.dispose();
  const threadId = d.controller.hub.list().find((v) => v.viewId === viewId)?.threadId;
  d.controller.detach(viewId);
  d.viewClosed?.(viewId, threadId);
  d.visibilityChanged();
}

function options(d: PanelDeps): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(d.extensionUri, "dist"), vscode.Uri.joinPath(d.extensionUri, "media"), d.iconsDir],
  };
}

/** Bind one webview to the hub; returns its view id. */
function connect(
  d: PanelDeps,
  webview: vscode.Webview,
  kind: ViewKind,
  o: { threadId?: string; visible: boolean; viewType: string },
): { viewId: string; subs: vscode.Disposable[] } {
  const viewId = d.controller.attach({ post: (m) => webview.postMessage(m) }, kind, { threadId: o.threadId, visible: o.visible });
  webview.options = options(d);
  d.webviewCreated(webview);
  webview.html = webviewHtml({
    cspSource: webview.cspSource,
    scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(d.extensionUri, "dist", "main.webview.js")).toString(),
    styleUri: webview.asWebviewUri(vscode.Uri.joinPath(d.extensionUri, "dist", "styles.css")).toString(),
    viewId,
    nonce: crypto.randomBytes(16).toString("hex"),
  });
  const subs = [
    webview.onDidReceiveMessage((m: ViewMsg) => {
      if (m.type === "route") void vscode.commands.executeCommand("setContext", `${o.viewType}Route`, m.view);
      void d.controller.receive(viewId, m);
    }),
  ];
  return { viewId, subs };
}

/** How many chats wait for the user; shown on the chat view's icon. */
export function waitingBadge(waiting: number): vscode.ViewBadge | undefined {
  if (!waiting) return undefined;
  return { value: waiting, tooltip: `${waiting} chat${waiting === 1 ? " needs" : "s need"} your input` };
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  private readonly views = new Set<vscode.WebviewView>();
  private badge: vscode.ViewBadge | undefined;

  constructor(private readonly d: PanelDeps) {}

  /** Count of chats waiting for input, on every sidebar chat view. */
  setWaiting(waiting: number): void {
    this.badge = waitingBadge(waiting);
    for (const v of this.views) v.badge = this.badge;
  }

  /** The badge number the open sidebar views show (0 for none). */
  shownBadge(): number {
    return Math.max(0, ...[...this.views].map((v) => Number(v.badge?.value ?? 0)));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const { viewId, subs } = connect(this.d, view.webview, "sidebar", { visible: view.visible, viewType: view.viewType });
    this.views.add(view);
    view.badge = this.badge;
    subs.push(
      view.onDidChangeVisibility(() => {
        this.d.controller.hub.setVisible(viewId, view.visible);
        this.d.visibilityChanged();
      }),
      view.onDidDispose(() => {
        this.views.delete(view);
        close(this.d, viewId, subs);
      }),
    );
    this.d.visibilityChanged();
  }
}

/** One editor tab pinned to `threadId`; returns its view id. */
export function openChatPanel(d: PanelDeps, threadId: string | undefined, title: string): string {
  const panel = vscode.window.createWebviewPanel("shipwreck.chatPanel", title, { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, { enableScripts: true });
  panel.iconPath = vscode.Uri.joinPath(d.extensionUri, "media", "brand", "shipwreck.svg");
  const { viewId, subs } = connect(d, panel.webview, "panel", { threadId, visible: true, viewType: "shipwreck.chatPanel" });
  subs.push(
    panel.onDidChangeViewState(() => {
      d.controller.hub.setVisible(viewId, panel.visible);
      d.visibilityChanged();
    }),
    panel.onDidDispose(() => {
      panels.delete(viewId);
      close(d, viewId, subs);
    }),
  );
  panels.set(viewId, panel);
  d.visibilityChanged();
  return viewId;
}

const panels = new Map<string, vscode.WebviewPanel>();

/** Bring the panel showing `threadId` to the front; false when none does. */
export function revealPanel(controller: HostController, threadId: string): boolean {
  for (const v of controller.hub.list()) {
    if (v.kind !== "panel" || v.threadId !== threadId) continue;
    const p = panels.get(v.viewId);
    if (p) {
      p.reveal();
      return true;
    }
  }
  return false;
}

/** Rename the panel showing `threadId`. */
export function retitlePanels(controller: HostController, title: (threadId: string) => string | undefined): void {
  for (const v of controller.hub.list()) {
    const p = v.kind === "panel" && v.threadId ? panels.get(v.viewId) : undefined;
    const t = v.threadId ? title(v.threadId) : undefined;
    if (p && t && p.title !== t) p.title = t;
  }
}
