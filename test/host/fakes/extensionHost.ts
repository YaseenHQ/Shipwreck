/*
 * Runs the real extension (`activate`) against the vscode fake, fake agent
 * processes and a temp global storage folder, and exposes it the way a user
 * reaches it: chat views that post and receive messages, and commands.
 *
 * The test file must mock `child_process` with `fakeAgents.current.spawn`
 * (vi.mock is hoisted per test file, so it cannot live here).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { vi } from "vitest";
import * as vscode from "vscode";
import { activate, deactivate } from "../../../src/extension";
import type { HostMsg, ViewMsg } from "../../../src/protocol";
import { fake, resetFake } from "../../vscode-fake";
import { fakeAgents, fakeCommand, FakeAgents } from "./fakeAgent";
import { ViewModel, type Screen } from "./screen";

type Callback = (...args: never[]) => unknown;

interface Memento {
  get<T>(key: string, fallback?: T): T | undefined;
  update(key: string, value: unknown): Promise<void>;
  keys(): readonly string[];
}

const memento = (): Memento => {
  const m = new Map<string, unknown>();
  return {
    get: <T>(k: string, d?: T) => (m.has(k) ? (m.get(k) as T) : d),
    update: async (k, v) => {
      if (v === undefined) m.delete(k);
      else m.set(k, v);
    },
    keys: () => [...m.keys()],
  };
};

/** One chat webview (sidebar view or editor panel) as the host sees it. */
export class FakeChatView {
  readonly posted: HostMsg[] = [];
  private readonly model = new ViewModel();
  readonly screen: Screen = this.model.screen;
  private receive: ((m: ViewMsg) => unknown) | undefined;
  private readonly visibility = new vscode.EventEmitter<void>();
  private readonly disposal = new vscode.EventEmitter<void>();
  private requestSeq = 0;
  visible = true;

  readonly webview = {
    options: {} as unknown,
    html: "",
    cspSource: "vscode-webview://fake",
    asWebviewUri: (u: unknown) => u,
    postMessage: async (m: HostMsg) => {
      this.posted.push(m);
      this.model.apply(m);
      return true;
    },
    onDidReceiveMessage: (cb: (m: ViewMsg) => unknown) => {
      this.receive = cb;
      return new vscode.Disposable(() => (this.receive = undefined));
    },
  };

  /** The WebviewView handed to the provider. */
  readonly view: { viewType: string; visible: boolean } & Record<string, unknown>;

  constructor(viewType: string) {
    const view = {
      viewType,
      webview: this.webview,
      onDidChangeVisibility: this.visibility.event,
      // Editor panels report visibility as a view-state change.
      onDidChangeViewState: this.visibility.event,
      onDidDispose: this.disposal.event,
      show: () => undefined,
      reveal: () => undefined,
      title: "",
      iconPath: undefined as unknown,
    };
    Object.defineProperty(view, "visible", { get: () => this.visible, enumerable: true });
    this.view = view as unknown as typeof this.view;
  }

  /** The view id the host put in the page. */
  get viewId(): string {
    const m = /data-view-id="([^"]+)"/.exec(this.webview.html);
    if (!m) throw new Error("the page has no view id");
    return m[1];
  }

  /** The webview script started: it says hello and gets its init. */
  hello(): void {
    this.send({ type: "hello", protocol: 2, viewId: this.viewId });
  }

  /** A message from the webview UI. */
  send(m: ViewMsg): void {
    if (!this.receive) throw new Error("view is not bound");
    void this.receive(m);
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.visibility.fire();
  }

  close(): void {
    this.disposal.fire();
  }

  /* ---- what the UI does ---- */

  /** Submit the composer; returns the requestId the ack will carry. */
  prompt(text: string): string {
    const requestId = `req-${++this.requestSeq}`;
    this.send({ type: "sendPrompt", text, attachments: [], requestId });
    return requestId;
  }

  /** Click an option on the pending permission card (or dismiss it). */
  answerPermission(optionId?: string): void {
    const card = this.screen.transcript.find((e) => e.kind === "permission" && e.state === "pending");
    if (!card) throw new Error("no pending permission card");
    this.send({ type: "permissionResponse", entryId: card.key, optionId });
  }

  sentOfType<T extends HostMsg["type"]>(type: T): Extract<HostMsg, { type: T }>[] {
    return this.posted.filter((m): m is Extract<HostMsg, { type: T }> => m.type === type);
  }
}

export interface ExtensionHost {
  agents: FakeAgents;
  /** Resolve a chat view, as VS Code does when the user opens it. */
  openView(viewId?: "shipwreck.chat" | "shipwreck.chatSecondary"): FakeChatView;
  /** Editor tabs the extension opened, oldest first. */
  panels: FakeChatView[];
  /** Run a registered command. */
  command(id: string, ...args: unknown[]): Promise<unknown>;
  commandIds(): string[];
  /** Network requests attempted. */
  fetches: string[];
  /** Tell the extension that settings under `section` changed (set `fake.config` first). */
  fireConfigChange(section: string): void;
  /** Global state, as later sessions would see it. */
  globalState: Memento;
  storageDir: string;
  /** What `activate` returned. */
  exports: Awaited<ReturnType<typeof activate>>;
  /** Deactivate; `keepStorage` leaves the storage folder for a later activation. */
  dispose(o?: { keepStorage?: boolean }): Promise<void>;
}

/**
 * Activate the extension with custom agents named `agents`, each backed by
 * a scripted fake agent.
 */
export async function startHost(o: {
  agents: string[];
  config?: Record<string, unknown>;
  globalState?: Memento;
  storageDir?: string;
  /** `context.extensionMode` (vscode.ExtensionMode); unset by default. */
  extensionMode?: number;
}): Promise<ExtensionHost> {
  resetFake();
  const agents = new FakeAgents();
  fakeAgents.current = agents;
  for (const name of o.agents) agents.add(name);

  fake.config = {
    customAgents: o.agents.map((name) => ({ name, command: fakeCommand(name), args: [] })),
    // Hermetic: no git snapshots, no IDE MCP bridge, no spawn at activation.
    changeSnapshots: false,
    ideTools: false,
    prewarm: false,
    ...o.config,
  };

  const fetches: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    fetches.push(String(url));
    throw new Error("network is disabled in tests");
  });

  const commands = new Map<string, Callback>();
  const providers = new Map<string, { resolveWebviewView(v: unknown): void }>();
  const restore: (() => void)[] = [];
  const patch = <T extends object, K extends keyof T>(obj: T, key: K, value: unknown) => {
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    const old = obj[key];
    (obj as Record<K, unknown>)[key] = value;
    restore.push(() => {
      if (had) obj[key] = old;
      else delete obj[key];
    });
  };
  const w = vscode.window as unknown as Record<string, unknown>;
  patch(vscode.commands, "registerCommand", (id: string, cb: Callback) => {
    commands.set(id, cb);
    return new vscode.Disposable(() => commands.delete(id));
  });
  // executeCommand still records the call, and runs the extension's own commands as VS Code does.
  const execute = vscode.commands.executeCommand;
  patch(vscode.commands, "executeCommand", async (id: string, ...args: unknown[]) => {
    const recorded = await execute(id, ...args);
    const cb = commands.get(id);
    return cb ? (cb as (...a: unknown[]) => unknown)(...args) : recorded;
  });
  patch(w, "registerWebviewViewProvider", (id: string, p: { resolveWebviewView(v: unknown): void }) => {
    providers.set(id, p);
    return new vscode.Disposable(() => providers.delete(id));
  });

  const configChanged = new vscode.EventEmitter<{ affectsConfiguration(s: string): boolean }>();
  patch(vscode.workspace, "onDidChangeConfiguration", configChanged.event);

  const panels: FakeChatView[] = [];
  patch(w, "createWebviewPanel", (viewType: string) => {
    const p = new FakeChatView(viewType);
    panels.push(p);
    return p.view;
  });

  const storageDir = o.storageDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-host-"));
  const globalState = o.globalState ?? memento();
  const root = path.resolve(__dirname, "../../..");
  const context = {
    globalState,
    workspaceState: memento(),
    globalStorageUri: vscode.Uri.file(storageDir),
    extensionUri: vscode.Uri.file(root),
    extensionPath: root,
    subscriptions: [] as { dispose(): unknown }[],
    extension: { id: "yaseen.shipwreck", packageJSON: { version: "0.0.0-test" } },
    extensionMode: o.extensionMode,
  };

  const exports = await activate(context as never);

  return {
    exports,
    agents,
    fetches,
    panels,
    globalState,
    storageDir,
    fireConfigChange(section) {
      configChanged.fire({ affectsConfiguration: (s) => s === section || s.startsWith(`${section}.`) || section.startsWith(`${s}.`) });
    },
    openView(viewId = "shipwreck.chatSecondary") {
      const provider = providers.get(viewId);
      if (!provider) throw new Error(`no provider for ${viewId}`);
      const v = new FakeChatView(viewId);
      provider.resolveWebviewView(v.view);
      return v;
    },
    async command(id, ...args) {
      const cb = commands.get(id);
      if (!cb) throw new Error(`command ${id} is not registered`);
      return (cb as (...a: unknown[]) => unknown)(...args);
    },
    commandIds: () => [...commands.keys()],
    async dispose(d?: { keepStorage?: boolean }) {
      await deactivate();
      for (const s of context.subscriptions.splice(0)) s.dispose();
      for (const undo of restore.reverse()) undo();
      vi.unstubAllGlobals();
      // Let killed processes and pending flushes settle before removing files.
      await new Promise<void>((r) => setTimeout(r, 20));
      if (!d?.keepStorage) fs.rmSync(storageDir, { recursive: true, force: true });
    },
  };
}
