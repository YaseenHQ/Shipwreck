/**
 * Composition root: builds every package behind its port and joins them
 * to the VS Code shell. Nothing here starts a process, reads agent files or
 * makes a request: agents start on the first intent, the registry is read
 * when the picker opens, threads load when a view joins.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AgentPool, type PooledClient } from "../acp/agentPool";
import { readTextFile, writeTextFile } from "../acp/clientFs";
import { AgentService } from "../agents/service";
import { which } from "../agents/util";
import { DiffContentStore } from "../edits/diffContentStore";
import { EditTracker } from "../edits/tracker";
import { bufferIo, diffReviewOpener, rescanAfterUnfocused, trackEditorEdits, vscodeWatchSource } from "../edits/vscodeIo";
import { SessionRegistry } from "../engine/sessions";
import type { AutoApprove } from "../engine/policy";
import { IdeServices } from "../ide/services";
import { formatNoteBatch } from "../ide/notes";
import { TodoCodeLens } from "../editorIntegration";
import type { AgentClient, AgentLauncher, Clock, FixRequest, LaunchSpec, McpServerSpec, TraceLevel } from "../protocol";
import { JournalThreadStore } from "../threads/journalStore";
import type { AgentDescriptor, CustomAgentConfig } from "../types";
import { HostController } from "./controller";
import { createDispatcher } from "./dispatch";
import { EditorBridge } from "./editorBridge";
import { WorkspaceWatch, registerAddToChat, workspaceRoots } from "./editor";
import { AcpTraffic, createLog } from "./log";
import { Notifier, type NotifyMode } from "./notify";
import { ChatViewProvider, retitlePanels, type PanelDeps } from "./panels";
import { Workbench } from "./workbench";
import { registerCommands } from "./commands";
import { findGit } from "./git";
import { createTestApi, type TestApi } from "./testApi";
import { SHUTDOWN_AGENT_GRACE_MS, SHUTDOWN_DEADLINE_MS } from "./shutdown";

const cfg = () => vscode.workspace.getConfiguration("shipwreck");

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => {
    const t = setTimeout(cb, ms);
    t.unref?.();
    return { dispose: () => clearTimeout(t) };
  },
};

export interface Host {
  /** Stop every agent (deactivate); resolves within about a second. */
  shutdown(): Promise<void>;
  dispose(): void;
  /** Only under the test runner: what test/e2e drives. */
  testApi?: TestApi;
}

export async function createHost(context: vscode.ExtensionContext): Promise<Host> {
  const storage = context.globalStorageUri.fsPath;
  const version = String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? "0.0.0");
  const log = createLog();
  const subs: vscode.Disposable[] = [log];

  /* ---- agents ---- */
  const specs = new Map<string, LaunchSpec>();
  const agents = new AgentService({
    storageDir: storage,
    state: context.globalState,
    registryUrl: () => cfg().get<string>("registryUrl", ""),
    customAgents: () => cfg().get<CustomAgentConfig[]>("customAgents", []),
    autoUpdate: () => cfg().get<boolean>("agents.autoUpdate", false),
    toIconUri: (p) => iconUri(p),
    inUse: (dir) => [...specs.values()].some((s) => [s.command, ...s.args].some((a) => path.isAbsolute(a) && a.startsWith(dir))),
  });
  const descriptor = (id: string): AgentDescriptor | undefined => agents.descriptors().find((a) => a.id === id);
  const agentName = (id: string) => descriptor(id)?.name ?? id.replace(/^custom:/, "");
  const traffic = new AcpTraffic(() => cfg().get<TraceLevel>("trace", "off"));
  subs.push(traffic);

  /* ---- storage and change tracking ---- */
  const diffs = new DiffContentStore();
  subs.push(diffs);
  const store = new JournalThreadStore(path.join(storage, "threads"));
  const tracker = cfg().get<boolean>("changeSnapshots", true)
    ? new EditTracker({ baseDir: path.join(storage, "changes"), git: findGit, watch: vscodeWatchSource, blobs: store, io: bufferIo, review: diffReviewOpener(diffs) })
    : undefined;
  const storeWithRecords = tracker ? Object.assign(store, {}) : store;
  if (tracker) subs.push(trackEditorEdits(tracker), rescanAfterUnfocused(tracker), { dispose: () => tracker.dispose() });
  await store.load();

  /* ---- engine ---- */
  const registry = new SessionRegistry({
    clock: realClock,
    store: storeWithRecords,
    changes: tracker,
    profiles: agents.profiles,
    settings: () => ({
      autoApprove: cfg().get<AutoApprove>("autoApprovePermissions", "never"),
      allowedCommands: cfg().get<string[]>("permissions.allowedCommands", []),
    }),
    readText: async (att) => {
      const uri = vscode.Uri.parse(att.uri);
      if (uri.scheme !== "file") return att.text ?? null;
      return readTextFile(uri.fsPath).catch(() => null);
    },
  });

  // The ACP layer is a separate file (dist/acp.js): activation never loads the SDK.
  let acp: Promise<AgentLauncher> | undefined;
  const launcher: AgentLauncher = {
    launch: async (...args) => {
      acp ??= import("../acp/launcher.js").then((m) =>
        m.createAgentLauncher({
          clientInfo: { name: "shipwreck", title: "Shipwreck", version },
          profiles: agents.profiles,
          fs: { readTextFile, writeTextFile },
          watchdog: path.join(__dirname, "agentWatchdog.cjs"),
        }),
      );
      // A failed load is retried on the next start rather than remembered.
      const loading = acp;
      return (await loading.catch((e: unknown) => {
        if (acp === loading) acp = undefined;
        throw e;
      })).launch(...args);
    },
  };

  // Both are assigned below; the pool's callbacks only run after that.
  // eslint-disable-next-line prefer-const
  let controller!: HostController;
  // eslint-disable-next-line prefer-const
  let wb!: Workbench;
  const isVisible = (agentId: string) => controller.hub.list().some((v) => v.visible && v.threadId && wb.agentOf(v.threadId) === agentId);
  const pool = new AgentPool({
    start: async (agentId) => {
      const r = await agents.launch(agentId);
      if (r.confirm) {
        const env = Object.entries(r.confirm.env).map(([k, v]) => `${k}=${v}`).join("\n");
        const pick = await vscode.window.showWarningMessage(
          `${agentName(agentId)} wants to start with settings that change how programs run (${r.confirm.keys.join(", ")}).`,
          { modal: true, detail: `Arguments: ${r.confirm.args.join(" ")}\n${env}` },
          "Start",
        );
        if (pick !== "Start") throw new Error("Start cancelled.");
        await agents.acceptLaunch(agentId, r.confirm.token);
      }
      specs.set(agentId, r.spec);
      const client = await launcher.launch(r.spec, workspaceRoots()[0] ?? storage, registry.handlers);
      traffic.watch(agentId, client);
      void agents.started(agentId).catch(() => undefined);
      const exit = client.onExit(() => {
        exit.dispose();
        specs.delete(agentId);
      });
      return client as PooledClient;
    },
    idleShutdownMinutes: () => cfg().get<number>("agents.idleShutdownMinutes", 10),
    isVisible,
  });
  subs.push(
    pool.onEvent((e) => {
      if (e.type === "crashed") log.warn(`${agentName(e.agentId)} exited (code ${e.exit.code ?? e.exit.signal}); it starts again on the next message.`);
      else if (e.type === "stopped") log.info(`${agentName(e.agentId)} stopped (${e.reason}).`);
      else if (e.type === "stalled") log.warn(`${agentName(e.agentId)} has sent nothing for 30 minutes.`);
    }),
  );

  /* ---- IDE ---- */
  const ide = new IdeServices({
    extensionPath: context.extensionPath,
    version,
    changes: tracker && {
      touch: (key, paths, readOnly) => tracker.touch(wb.sessionOf(key) ?? key, paths, readOnly),
      beforeWrite: (key, p) => tracker.beforeWrite(wb.sessionOf(key) ?? key, p),
    },
    agentName: () => (wb?.agentId ? agentName(wb.agentId) : "Agent"),
    log: (m) => log.info(m),
  });
  subs.push(ide.register());
  const mcpServers = async (client: AgentClient, key: string): Promise<McpServerSpec[]> => {
    await ide.ready();
    const own = userMcpServers(log.warn);
    return [...own, ...ide.mcpServersFor(client.caps, key).filter((s) => !own.some((o) => o.name === s.name))];
  };

  /* ---- views ---- */
  // Webview URIs depend only on the window, so the first webview's mapping serves every view.
  let toWebview: ((u: vscode.Uri) => string) | undefined;
  const iconUri = (p: string) => toWebview?.(vscode.Uri.file(p)) ?? "";
  const editor = new EditorBridge(
    ide,
    (slice) => controller.state.set("editor", slice),
    (viewId, msg) => controller.hub.sendTo(viewId, msg),
    () => cfg().get<boolean>("context.activeFile", true),
  );
  subs.push({ dispose: () => editor.dispose() });

  controller = new HostController({
    sessions: {
      open: async (threadId) => void (await registry.open(threadId)),
      tail: (t) => wb.tail(t),
      threadState: (t) => wb.threadState(t),
      onOps: (cb) => registry.onEvent((e) => e.type === "tx" && cb(e.threadId, e.ops)),
      onThreadState: (cb) =>
        registry.onEvent((e) => {
          if (e.type === "session") {
            cb(e.threadId, "session", e.value);
            cb(e.threadId, "caps", wb.threadState(e.threadId).caps);
          } else if (e.type === "queue") cb(e.threadId, "queue", e.value);
          else if (e.type === "background") cb(e.threadId, "background", e.value);
        }),
      handle: (msg, from) => dispatch(msg, from),
      joined: (viewId, threadId) => {
        const t = registry.get(threadId);
        if (!t) return;
        for (const id of t.terminals.keys()) {
          const out = t.terminalOutput(id);
          if (!out) continue;
          controller.hub.sendTo(viewId, { type: "term.state", terminalId: id, ...termState(out.fields) });
          if (out.text) controller.hub.sendTo(viewId, { type: "term.append", terminalId: id, offset: out.offset, text: out.text });
        }
      },
    },
    store,
    clock: realClock,
    log,
  });
  subs.push(controller);

  wb = new Workbench({
    registry,
    agents: {
      acquire: (id) => pool.acquire(id),
      retain: (id, reason) => pool.retain(id, reason),
      name: agentName,
      available: (id) => !!descriptor(id)?.installed,
      version: (id) => descriptor(id)?.version,
      terminalLogin: (id, methodId) => terminalLogin(specs.get(id), pool.get(id)?.authMethods.find((m) => m.methodId === methodId)),
    },
    store,
    state: controller.state,
    ui: {
      toast: (level, text) => void (level === "error" ? vscode.window.showErrorMessage : level === "warning" ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(text),
      confirm: async (text, ...buttons) => vscode.window.showWarningMessage(text, { modal: true }, ...buttons),
    },
    clock: realClock,
    mcpServers,
    roots: workspaceRoots,
    bindChanges: tracker && ((s, t) => tracker.bindThread(s, t)),
    writeTranscript: async (threadId, md) => {
      const file = path.join(storage, "handoff", `${threadId.replace(/[^\w.-]/g, "_")}.md`);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, md, "utf8");
      return vscode.Uri.file(file).toString();
    },
    memory: context.globalState,
    // A registry id, or a custom agent's name (its id is "custom:<name>").
    defaultAgent: () => {
      const pick = cfg().get<string>("defaultAgent", "").trim();
      if (!pick) return undefined;
      const custom = cfg().get<{ name?: string }[]>("customAgents", []).some((c) => c.name === pick);
      return custom ? `custom:${pick}` : pick;
    },
    show: (viewId, threadId) => controller.show(viewId, threadId),
    focused: () => controller.focusedThread,
    carryContext: () => cfg().get<boolean>("threads.carryContext", true),
    switchWhileRunning: () => cfg().get<"keepRunning" | "ask">("switchWhileRunning", "keepRunning"),
  });
  subs.push(wb);

  /* ---- global slices ---- */
  // Only views read these slices. Until the first webview exists the catalog (registry
  // cache, platform probe, installed records) is not built; `webviewCreated` publishes them.
  const publishAgents = () => {
    if (!toWebview) return;
    controller.state.update("agents", { list: agents.descriptors() });
    publishModels();
  };
  const publishModels = () => {
    if (!toWebview) return;
    const installed = agents.descriptors().filter((a) => a.installed);
    const list = registry.models.list(installed.map((a) => ({ agentId: a.id, version: a.version })));
    controller.state.set("models", list.map((m) => ({ ...m, preferredValue: wb.preferredModel(m.agentId) ?? m.preferredValue })));
  };
  wb.onPreferredModel = publishModels;
  const prefs = {
    get: () => context.globalState.get<Record<string, unknown>>("shipwreck.prefs", {}),
    set: async (values: Record<string, unknown>) => {
      await context.globalState.update("shipwreck.prefs", values);
      publishPrefs();
    },
  };
  const publishPrefs = () => controller.state.set("prefs", { values: prefs.get(), showCost: cfg().get<boolean>("showCost", false) });
  const publishThreadsConfig = () => {
    controller.state.update("threads", { scope: cfg().get<"workspace" | "all">("threads.scope", "workspace"), importFromAgents: cfg().get<boolean>("threads.importFromAgents", true) });
    wb.publishThreads();
  };
  const workspace = new WorkspaceWatch((w) => controller.state.set("workspace", w));
  subs.push(workspace, agents.onDidChange(publishAgents), registry.models.onDidChange(publishModels));
  publishAgents();
  publishPrefs();
  publishThreadsConfig();
  controller.state.set("workspace", workspace.read());
  controller.state.set("editor", editor.slice());

  /* ---- the chat views, their waiting badge, and notifications ---- */
  const panelDeps: PanelDeps = {
    controller,
    extensionUri: context.extensionUri,
    iconsDir: vscode.Uri.file(path.join(storage, "icons")),
    webviewCreated: (webview) => {
      if (toWebview) return;
      toWebview = (u) => webview.asWebviewUri(u).toString();
      agents.customAgentsChanged(); // rebuild descriptors with icon URIs
    },
    viewClosed: (viewId, threadId) => {
      const shown = !!threadId && (controller.focusedThread === threadId || controller.hub.list().some((v) => v.threadId === threadId));
      wb.viewClosed(viewId, shown ? undefined : threadId);
    },
    visibilityChanged: () => {
      const any = controller.hub.anyVisible();
      editor.setActive(any);
      if (any) void agents.viewShown().catch(() => undefined);
      pool.refresh();
      notifier.cards();
      for (const v of controller.hub.list()) if (v.visible && v.threadId) registry.markSeen(v.threadId);
    },
  };
  const provider = new ChatViewProvider(panelDeps);
  const refreshBadge = () => provider.setWaiting(controller.state.get("activity").filter((a) => a.state === "needs_input").length);
  refreshBadge();
  const notifier = new Notifier({
    mode: () => cfg().get<NotifyMode>("notifications", "whenHidden"),
    visible: (t) => controller.hub.isThreadVisible(t),
    title: (t) => store.getMeta(t)?.title ?? "chat",
    agentName,
    open: (t) => void vscode.commands.executeCommand("shipwreck.loadSessionById", t),
    permissionPending: () => {
      const t = controller.focusedThread;
      return !!t && registry.broker.pendingIn(t) > 0;
    },
  });
  subs.push(notifier);
  subs.push(
    controller.state.onDidChange((slice, value) => {
      if (slice === "activity") {
        notifier.activity(value as never);
        refreshBadge();
        for (const a of value as { threadId: string; state: string }[]) {
          if ((a.state === "done" || a.state === "failed") && controller.hub.isThreadVisible(a.threadId)) registry.markSeen(a.threadId);
        }
      } else if (slice === "threads") {
        retitlePanels(controller, (t) => store.getMeta(t)?.title);
      }
    }),
  );

  /* ---- dispatch ---- */
  const install = async (agentId: string) => {
    const name = agentName(agentId);
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Installing ${name}…` }, (progress) =>
        agents.install(agentId, { onProgress: (p) => progress.report({ message: p.message }) }),
      );
      void vscode.window.showInformationMessage(`${name} installed.`);
    } catch (err) {
      void vscode.window.showErrorMessage(`Failed to install ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const uninstall = async (agentId: string) => {
    const name = agentName(agentId);
    if ((await vscode.window.showWarningMessage(`Uninstall ${name}?`, { modal: true }, "Uninstall")) !== "Uninstall") return;
    await pool.stop(agentId);
    await agents.uninstall(agentId);
  };
  const dispatch = createDispatcher({
    wb,
    registry,
    changes: tracker,
    editor,
    diffs,
    agents: {
      install,
      uninstall,
      refresh: () => agents.refreshRegistry(),
      pickerOpened: () => void agents.pickerOpened(agents.descriptors().map((a) => a.id)).catch(() => undefined),
    },
    prefs,
    sendTo: (viewId, msg) => controller.hub.sendTo(viewId, msg),
    route: () => undefined,
    revealTerminal: (threadId, terminalId) => {
      const out = registry.get(threadId)?.terminalOutput(terminalId);
      if (out) void vscode.workspace.openTextDocument({ content: out.text, language: "log" }).then((d) => vscode.window.showTextDocument(d, { preview: true }));
    },
    refreshThreads: publishThreadsConfig,
    log: (m) => log.warn(m),
  });

  /* ---- terminal output ---- */
  subs.push(
    registry.onEvent((e) => {
      if (e.type !== "terminal") return;
      if (e.state) controller.hub.sendToThread(e.threadId, { type: "term.state", terminalId: e.terminalId, ...termState(e.state) });
      if (e.append) controller.hub.sendToThread(e.threadId, { type: "term.append", terminalId: e.terminalId, offset: e.append.offset, text: e.append.text });
    }),
  );

  /* ---- registration ---- */
  const todoLens = new TodoCodeLens(() => (wb.agentId ? agentName(wb.agentId) : "Agent"));
  subs.push(
    vscode.window.registerWebviewViewProvider("shipwreck.chat", provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider("shipwreck.chatSecondary", provider, { webviewOptions: { retainContextWhenHidden: true } }),
    ...registerAddToChat(async (atts) => {
      await vscode.commands.executeCommand("shipwreck.openChat");
      for (const v of controller.hub.list()) if (v.kind === "sidebar") controller.hub.sendTo(v.viewId, { type: "attach", attachments: atts.map((a) => editor.enrich(a)) });
      for (const v of controller.hub.list()) if (v.kind === "sidebar") controller.hub.sendTo(v.viewId, { type: "ui", action: "focusComposer" });
    }),
    ...registerCommands({ context, controller, wb, registry, store, agents, pool, traffic, log, panelDeps, agentName, install, uninstall, publishAgents }),
    todoLens,
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, todoLens),
    vscode.commands.registerCommand("shipwreck.implementTodo", (uri: vscode.Uri, line: number, comment: string) =>
      wb.sendText(undefined, `Implement this TODO: ${comment}`, [
        { uri: uri.toString(), name: path.basename(uri.fsPath), kind: "selection", range: { startLine: line + 1, endLine: line + 1 } },
      ]),
    ),
    ide.onNotesSubmitted((batch) => {
      const files = [...new Set(batch.notes.map((n) => n.uri))];
      void wb.sendText(batch.threadId, formatNoteBatch(batch), files.map((uri) => ({ uri, name: path.basename(vscode.Uri.parse(uri).fsPath), kind: "file" })));
    }),
    ide.fixWithAgent((req) => void wb.sendText(undefined, fixPrompt(req), [{ uri: req.uri, name: path.basename(vscode.Uri.parse(req.uri).fsPath), kind: "selection", range: req.range }])),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("shipwreck.customAgents")) agents.customAgentsChanged();
      if (e.affectsConfiguration("shipwreck.registryUrl")) void agents.refreshRegistry().catch(() => undefined);
      if (e.affectsConfiguration("shipwreck.showCost")) publishPrefs();
      if (e.affectsConfiguration("shipwreck.threads")) publishThreadsConfig();
      if (e.affectsConfiguration("shipwreck.trace")) traffic.levelChanged();
      if (e.affectsConfiguration("shipwreck.agents.idleShutdownMinutes")) pool.refresh();
    }),
  );

  let shut: Promise<void> | undefined;
  const shutdown = () =>
    (shut ??= (async () => {
      const deadline = new Promise<void>((r) => setTimeout(r, SHUTDOWN_DEADLINE_MS).unref?.());
      const stopped = [pool.dispose({ graceMs: SHUTDOWN_AGENT_GRACE_MS }), store.dispose(), agents.dispose(), tracker?.flush()];
      await Promise.race([Promise.allSettled(stopped).then(() => undefined), deadline]);
    })());

  return {
    shutdown,
    testApi:
      context.extensionMode === vscode.ExtensionMode.Test
        ? createTestApi({ controller, tail: (t) => wb.tail(t), threadState: (t) => wb.threadState(t), badge: () => provider.shownBadge() })
        : undefined,
    dispose: () => {
      void shutdown();
      for (const s of subs.splice(0).reverse()) {
        try {
          s.dispose();
        } catch (err) {
          log.warn("dispose failed", err);
        }
      }
      registry.dispose();
      ide.dispose();
    },
  };
}

const termState = (f: { command?: string; cwd?: string; exitStatus?: { exitCode?: number | null; signal?: string | null } | null }) => ({
  ...(f.command ? { command: f.command } : {}),
  ...(f.cwd ? { cwd: f.cwd } : {}),
  ...(f.exitStatus ? { exit: { code: f.exitStatus.exitCode ?? null, signal: f.exitStatus.signal ?? null } } : {}),
});

/** `shipwreck.mcpServers` as session specs: commands made absolute; entries that cannot start are dropped with a log line. */
export function userMcpServers(warn: (m: string) => void, configured = cfg().get<Record<string, { command?: string; url?: string; args?: string[]; env?: Record<string, string>; type?: string }>>("mcpServers", {})): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  for (const [name, s] of Object.entries(configured)) {
    if (s.type === "sse") {
      warn(`MCP server "${name}" uses SSE, which agents no longer accept; it was left out.`);
      continue;
    }
    if (s.url) {
      out.push({ type: "http", name, url: s.url, headers: [] });
      continue;
    }
    const command = s.command && (path.isAbsolute(s.command) ? s.command : which(s.command));
    if (!command) {
      warn(`MCP server "${name}": ${s.command ?? "(no command)"} was not found on PATH; it was left out.`);
      continue;
    }
    out.push({ type: "stdio", name, command, args: s.args ?? [], env: Object.entries(s.env ?? {}).map(([n, value]) => ({ name: n, value })) });
  }
  return out;
}

/** Run a terminal sign-in method: the agent's command with the method's arguments, in a terminal the user sees. */
async function terminalLogin(spec: LaunchSpec | undefined, method: { args?: string[]; env?: { name: string; value: string }[] } | undefined): Promise<boolean> {
  if (!spec || !method) return false;
  const env: Record<string, string> = { ...spec.env };
  for (const e of method.env ?? []) env[e.name] = e.value;
  const term = vscode.window.createTerminal({ name: "Sign in", shellPath: spec.command, shellArgs: [...spec.args, ...(method.args ?? [])], env });
  term.show();
  return new Promise<boolean>((resolve) => {
    const sub = vscode.window.onDidCloseTerminal((t) => {
      if (t !== term) return;
      sub.dispose();
      resolve(t.exitStatus?.code === 0);
    });
  });
}

/** "Fix with agent": the diagnostics as a prompt; the lines go along as a selection attachment. */
export function fixPrompt(req: FixRequest): string {
  const uri = vscode.Uri.parse(req.uri);
  const where = `${uri.scheme === "file" ? vscode.workspace.asRelativePath(uri, false) : req.uri}:${req.range.startLine}-${req.range.endLine}`;
  const problems = req.diagnostics.map((d) => `- ${d.severity}: ${d.message}${d.source ? ` (${d.source}${d.code ? ` ${d.code}` : ""})` : ""}`);
  return [`Fix ${req.diagnostics.length === 1 ? "this problem" : "these problems"} in ${where}:`, ...problems].join("\n");
}
