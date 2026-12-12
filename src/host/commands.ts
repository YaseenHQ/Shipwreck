/**
 * Every `shipwreck.*` command the shell contributes, except the editor
 * "Add to chat" commands (editor.ts) and the IDE notes and fix commands
 * (ide/services.ts).
 */

import * as vscode from "vscode";
import type { AgentPool } from "../acp/agentPool";
import type { AgentService } from "../agents/service";
import type { SessionRegistry } from "../engine/sessions";
import type { JournalThreadStore } from "../threads/journalStore";
import type { AgentDescriptor, CustomAgentConfig } from "../types";
import type { HostController } from "./controller";
import { exportThread } from "./exportMarkdown";
import { type AcpTraffic, type Log, saveTrace } from "./log";
import { openChatPanel, revealPanel, type PanelDeps } from "./panels";
import type { SessionItem } from "./sessionsView";
import type { Workbench } from "./workbench";

export interface CommandDeps {
  context: vscode.ExtensionContext;
  controller: HostController;
  wb: Workbench;
  registry: SessionRegistry;
  store: JournalThreadStore;
  agents: AgentService;
  pool: AgentPool;
  traffic: AcpTraffic;
  log: Log;
  panelDeps: PanelDeps;
  agentName(agentId: string): string;
  install(agentId: string): Promise<void>;
  uninstall(agentId: string): Promise<void>;
  publishAgents(): void;
}

type AgentArg = string | AgentDescriptor | { agent: AgentDescriptor } | undefined;
const agentIdOf = (arg: AgentArg): string | undefined => (typeof arg === "string" ? arg : arg && "agent" in arg ? arg.agent.id : arg?.id);
const threadIdOf = (arg: SessionItem | string | undefined): string | undefined => (typeof arg === "string" ? arg : arg?.thread.id);

export function registerCommands(d: CommandDeps): vscode.Disposable[] {
  const { controller, wb, registry, store } = d;
  const reg = (id: string, fn: (...args: never[]) => unknown) => vscode.commands.registerCommand(id, fn);

  /** Focus the chat view, whichever container holds it; an editor tab when neither can be shown. */
  const focusChat = async (): Promise<void> => {
    for (const cmd of ["shipwreck.chatSecondary.focus", "shipwreck.chat.focus"]) {
      try {
        await vscode.commands.executeCommand(cmd);
        return;
      } catch {
        /* that container is hidden by its `when` clause */
      }
    }
    newTab(controller.focusedThread);
  };

  /** Send a UI action to the sidebar views (opening them first). */
  const sidebarUi = async (action: "openCatalog" | "openHistory" | "closeView" | "focusComposer") => {
    await focusChat();
    for (const v of controller.hub.list()) if (v.kind === "sidebar") controller.hub.sendTo(v.viewId, { type: "ui", action });
  };

  /** An editor tab on `threadId`, or on a new chat. */
  const newTab = (threadId?: string): void => {
    const title = threadId ? (store.getMeta(threadId)?.title ?? "Chat") : "New chat";
    const viewId = openChatPanel(d.panelDeps, threadId, title);
    if (!threadId) void wb.newChat({ viewId, threadId: undefined });
  };

  const openThread = async (threadId: string) => {
    if (revealPanel(controller, threadId)) return;
    await focusChat();
    await wb.openThread(threadId);
  };

  const focusedThread = () => controller.focusedThread;

  return [
    reg("shipwreck.openChat", focusChat),
    reg("shipwreck.openChatInEditor", () => newTab(focusedThread())),
    reg("shipwreck.newChatTab", () => newTab()),
    reg("shipwreck.newSession", async () => {
      await sidebarUi("closeView");
      await wb.newChat();
    }),
    reg("shipwreck.cancelTurn", () => {
      const t = focusedThread();
      if (t) registry.cancel(t);
    }),
    reg("shipwreck.authenticate", () => wb.authenticate()),
    reg("shipwreck.signOut", () => wb.signOut()),
    reg("shipwreck.focusComposer", () => sidebarUi("focusComposer")),
    reg("shipwreck.refreshRegistry", async () => {
      await d.agents.refreshRegistry();
      void vscode.window.showInformationMessage("Agent registry refreshed.");
    }),
    reg("shipwreck.selectAgentById", (id: string) => wb.selectAgent(id)),
    reg("shipwreck.loadSessionById", (id: string) => openThread(id)),
    reg("shipwreck.selectAgent", async (arg?: AgentArg) => {
      const direct = agentIdOf(arg);
      if (direct && d.agents.descriptors().some((a) => a.id === direct && a.installed)) return wb.selectAgent(direct);
      const installed = d.agents.descriptors().filter((a) => a.installed);
      if (!installed.length) {
        void vscode.window.showInformationMessage("No agents installed yet. Browse the catalog to add one.");
        return sidebarUi("openCatalog");
      }
      const picked = await vscode.window.showQuickPick(
        installed.map((a) => ({ label: a.name, description: a.version ? `v${a.version}` : undefined, detail: a.description, id: a.id })),
        { title: "Agents", placeHolder: "Select an agent", matchOnDescription: true, matchOnDetail: true },
      );
      if (picked) await wb.selectAgent(picked.id);
    }),
    reg("shipwreck.installAgent", async (arg?: AgentArg) => {
      const id = agentIdOf(arg);
      if (id) await d.install(id);
      else await sidebarUi("openCatalog");
    }),
    reg("shipwreck.uninstallAgent", async (arg?: AgentArg) => {
      const id = agentIdOf(arg);
      if (id) await d.uninstall(id);
    }),
    reg("shipwreck.browseRegistry", () => sidebarUi("openCatalog")),
    reg("shipwreck.showHistory", () => sidebarUi("openHistory")),
    reg("shipwreck.closeAgents", () => sidebarUi("closeView")),
    reg("shipwreck.closeHistory", () => sidebarUi("closeView")),
    reg("shipwreck.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${d.context.extension.id}`)),
    reg("shipwreck.addCustomAgent", async () => {
      const name = await vscode.window.showInputBox({
        title: "Add custom agent (1/2)",
        prompt: "Display name",
        placeHolder: "my-agent",
        validateInput: (v) => (v.trim() ? undefined : "Name is required"),
      });
      if (!name) return;
      const command = await vscode.window.showInputBox({
        title: "Add custom agent (2/2)",
        prompt: "Command that starts the ACP agent, with any arguments",
        placeHolder: "e.g. /usr/local/bin/my-agent --acp",
        validateInput: (v) => (v.trim() ? undefined : "Command is required"),
      });
      if (!command) return;
      const parts = (command.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((p) => p.replace(/^"|"$/g, ""));
      const [cmd, ...args] = parts;
      const cfg = vscode.workspace.getConfiguration("shipwreck");
      const existing = cfg.get<CustomAgentConfig[]>("customAgents", []);
      await cfg.update("customAgents", [...existing.filter((a) => a.name !== name), { name, command: cmd, args }], vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`Custom agent "${name}" added.`);
    }),
    reg("shipwreck.exportMarkdown", async (arg?: SessionItem | string) => {
      const id = threadIdOf(arg) ?? focusedThread();
      const t = id ? await registry.open(id) : undefined;
      if (!id || !t?.transcript.size) {
        void vscode.window.showInformationMessage("Nothing to export yet.");
        return;
      }
      const meta = store.getMeta(id);
      await exportThread(meta?.title ?? "Chat", t.transcript.entries, d.agentName, meta?.agents[0]);
    }),
    reg("shipwreck.showAcpLog", () => d.traffic.show()),
    reg("shipwreck.saveAcpTrace", () => saveTrace(d.traffic)),
    reg("shipwreck.showLog", () => d.log.show()),
    reg("shipwreck.permission.approve", () => {
      const t = focusedThread();
      if (t) registry.respondNewest(t, "approve");
    }),
    reg("shipwreck.permission.reject", () => {
      const t = focusedThread();
      if (t) registry.respondNewest(t, "reject");
    }),
    reg("shipwreck.stopAgents", async () => {
      for (const a of d.agents.descriptors()) if (d.pool.get(a.id)) await d.pool.stop(a.id);
    }),
    reg("shipwreck.sessions.open", (arg?: SessionItem | string) => {
      const id = threadIdOf(arg);
      if (id) return openThread(id);
    }),
    reg("shipwreck.sessions.openInTab", (arg?: SessionItem | string) => {
      const id = threadIdOf(arg);
      if (id && !revealPanel(controller, id)) newTab(id);
    }),
    reg("shipwreck.sessions.pin", (arg?: SessionItem | string) => {
      const id = threadIdOf(arg);
      if (id) wb.updateThread(id, { pinned: !store.getMeta(id)?.pinned });
    }),
    reg("shipwreck.sessions.archive", (arg?: SessionItem | string) => {
      const id = threadIdOf(arg);
      if (id) wb.updateThread(id, { archived: true });
    }),
    reg("shipwreck.sessions.markDone", (arg?: SessionItem | string) => {
      const id = threadIdOf(arg);
      if (id) registry.markSeen(id);
    }),
    reg("shipwreck.sessions.delete", (arg?: SessionItem | string) => {
      const id = threadIdOf(arg);
      if (id) return wb.deleteThread(id);
    }),
  ];
}
