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
import { activate } from "../../../src/extension";
import type { HostMessage, WebviewMessage } from "../../../src/types";
import { fake, resetFake } from "../../vscode-fake";
import { fakeAgents, fakeCommand, FakeAgents } from "./fakeAgent";
import { applyLegacy, emptyScreen, type Screen } from "./screen";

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
  readonly posted: HostMessage[] = [];
  readonly screen: Screen = emptyScreen();
  private receive: ((m: WebviewMessage) => unknown) | undefined;
  private readonly visibility = new vscode.EventEmitter<void>();
  private readonly disposal = new vscode.EventEmitter<void>();
  private requestSeq = 0;
  visible = true;

  readonly webview = {
    options: {} as unknown,
    html: "",
    cspSource: "vscode-webview://fake",
    asWebviewUri: (u: unknown) => u,
    postMessage: async (m: HostMessage) => {
      this.posted.push(m);
      applyLegacy(this.screen, m);
      return true;
    },
    onDidReceiveMessage: (cb: (m: WebviewMessage) => unknown) => {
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
      onDidDispose: this.disposal.event,
      show: () => undefined,
    };
    Object.defineProperty(view, "visible", { get: () => this.visible, enumerable: true });
    this.view = view as unknown as typeof this.view;
  }

  /** A message from the webview UI. */
  send(m: WebviewMessage): void {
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

  /* ---- what the UI does, in 0.1.x messages ---- */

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

  sentOfType<T extends HostMessage["type"]>(type: T): Extract<HostMessage, { type: T }>[] {
    return this.posted.filter((m): m is Extract<HostMessage, { type: T }> => m.type === type);
  }
}

export interface LegacyHost {
  agents: FakeAgents;
  /** Resolve a chat view, as VS Code does when the user opens it. */
  openView(viewId?: "shipwreck.chat" | "shipwreck.chatSecondary"): FakeChatView;
  /** Run a registered command. */
  command(id: string, ...args: unknown[]): Promise<unknown>;
  commandIds(): string[];
  /** Network requests attempted. */
  fetches: string[];
  /** Global state, as later sessions would see it. */
  globalState: Memento;
  storageDir: string;
  /** Deactivate; `keepStorage` leaves the storage folder for a later activation. */
  dispose(o?: { keepStorage?: boolean }): Promise<void>;
}

/**
 * Activate the extension with custom agents named `agents`, each backed by
 * a scripted fake agent.
 */
export async function startLegacyHost(o: {
  agents: string[];
  config?: Record<string, unknown>;
  globalState?: Memento;
  storageDir?: string;
}): Promise<LegacyHost> {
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
  const ws = vscode.workspace as unknown as Record<string, unknown>;
  patch(vscode.commands, "registerCommand", (id: string, cb: Callback) => {
    commands.set(id, cb);
    return new vscode.Disposable(() => commands.delete(id));
  });
  patch(w, "registerWebviewViewProvider", (id: string, p: { resolveWebviewView(v: unknown): void }) => {
    providers.set(id, p);
    return new vscode.Disposable(() => providers.delete(id));
  });
  patch(ws, "registerTextDocumentContentProvider", () => new vscode.Disposable(() => undefined));
  patch(w, "createStatusBarItem", () => ({ show() {}, hide() {}, dispose() {} }));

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
  };

  await activate(context as never);

  return {
    agents,
    fetches,
    globalState,
    storageDir,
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
      for (const s of context.subscriptions.splice(0)) s.dispose();
      for (const undo of restore.reverse()) undo();
      vi.unstubAllGlobals();
      // Let killed processes and pending flushes settle before removing files.
      await new Promise<void>((r) => setTimeout(r, 20));
      if (!d?.keepStorage) fs.rmSync(storageDir, { recursive: true, force: true });
    },
  };
}
