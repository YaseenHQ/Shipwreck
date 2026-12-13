/*
 * The "vscode" module for vitest (aliased in vitest.config.ts):
 * only the surface host modules touch, no real VS Code.
 *
 * Tests steer it through `fake` instead of globals, and call `resetFake()`
 * in `beforeEach` when they change it.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";

type Fn = (...args: never[]) => unknown;

export class Disposable {
  constructor(private readonly fn?: () => void) {}
  static from(...items: { dispose(): unknown }[]): Disposable {
    return new Disposable(() => items.forEach((i) => i.dispose()));
  }
  dispose(): void {
    this.fn?.();
  }
}

export class EventEmitter<T> {
  private readonly listeners = new Set<(e: T) => unknown>();
  readonly event = (fn: (e: T) => unknown): Disposable => {
    this.listeners.add(fn);
    return new Disposable(() => this.listeners.delete(fn));
  };
  fire(e: T): void {
    for (const f of this.listeners) f(e);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export interface FakeUri {
  fsPath: string;
  scheme: string;
  path: string;
  toString(): string;
  with(change: { path?: string }): FakeUri;
}

const toUri = (p: string): FakeUri => ({
  fsPath: p,
  scheme: "file",
  path: p.replace(/\\/g, "/"),
  toString: () => "file:///" + String(p).replace(/\\/g, "/").replace(/^\//, ""),
  with: (x) => toUri(x.path ?? p),
});

/** Test controls. */
export const fake = {
  /** Values returned by getConfiguration().get(key); absent keys return the caller's default. */
  config: {} as Record<string, unknown>,
  configUpdates: [] as { key: string; value: unknown; target: unknown }[],
  /** workspace.fs overrides by method name. */
  fs: {} as Partial<Record<"readFile" | "writeFile" | "createDirectory" | "stat" | "readDirectory" | "delete", Fn>>,
  messages: [] as { level: "error" | "warning" | "info"; args: unknown[] }[],
  /** Answer for show*Message calls (the picked item). */
  messageAnswer: undefined as unknown,
  commands: [] as { command: string; args: unknown[] }[],
  workspaceFolders: [{ uri: toUri(process.env.ACP_SHIM_WS ?? path.join(path.sep, "ws-test")), name: "ws-test", index: 0 }],
};

export function resetFake(): void {
  fake.config = {};
  fake.configUpdates = [];
  fake.fs = {};
  fake.messages = [];
  fake.messageAnswer = undefined;
  fake.commands = [];
}

const noopEvent = () => new Disposable();

export const Uri = {
  file: toUri,
  parse: (s: string): FakeUri =>
    /^file:\/\//i.test(s) ? toUri(fileURLToPath(s.replace(/#.*$/, ""))) : { ...toUri(s), toString: () => s },
  joinPath: (u: FakeUri, ...parts: string[]): FakeUri => toUri(path.join(u.fsPath, ...parts)),
};

const fsStub = {
  readFile: async () => new Uint8Array(),
  writeFile: async () => undefined,
  createDirectory: async () => undefined,
  stat: async () => ({ type: 2, ctime: 0, mtime: 0, size: 0 }),
  readDirectory: async () => [],
  delete: async () => undefined,
};

export const workspace = {
  get workspaceFolders() {
    return fake.workspaceFolders;
  },
  textDocuments: [] as unknown[],
  getConfiguration: () => ({
    get: <T>(key: string, fallback?: T): T | undefined =>
      Object.prototype.hasOwnProperty.call(fake.config, key) ? (fake.config[key] as T) : fallback,
    update: async (key: string, value: unknown, target?: unknown) => {
      fake.configUpdates.push({ key, value, target });
    },
    inspect: (key: string) =>
      Object.prototype.hasOwnProperty.call(fake.config, key) ? { globalValue: fake.config[key] } : undefined,
  }),
  fs: Object.fromEntries(
    Object.entries(fsStub).map(([k, stub]) => [
      k,
      (...a: never[]) => (fake.fs[k as keyof typeof fsStub] ?? (stub as Fn))(...a),
    ]),
  ) as Record<keyof typeof fsStub, Fn>,
  findFiles: async () => [],
  openTextDocument: async () => ({ getText: () => "", uri: toUri("x") }),
  asRelativePath: (p: unknown) => String(p),
  onDidChangeWorkspaceFolders: noopEvent,
  onDidChangeTextDocument: noopEvent,
  onDidChangeConfiguration: noopEvent,
  onDidOpenTextDocument: noopEvent,
  onDidCloseTextDocument: noopEvent,
  registerTextDocumentContentProvider: () => new Disposable(),
  createFileSystemWatcher: () => ({
    onDidCreate: noopEvent,
    onDidChange: noopEvent,
    onDidDelete: noopEvent,
    dispose: () => {},
  }),
  applyEdit: async () => true,
};

const message = (level: "error" | "warning" | "info") => async (...args: unknown[]) => {
  fake.messages.push({ level, args });
  return fake.messageAnswer;
};

export const window = {
  showErrorMessage: message("error"),
  showWarningMessage: message("warning"),
  showInformationMessage: message("info"),
  showQuickPick: async () => undefined,
  showOpenDialog: async () => undefined,
  showTextDocument: async () => ({ selection: undefined }),
  createWebviewPanel: () => ({ webview: { postMessage: async () => true }, dispose: () => {} }),
  createTerminal: () => ({ show: () => {}, sendText: () => {}, dispose: () => {} }),
  createOutputChannel: () => ({
    appendLine: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    show: () => {},
    dispose: () => {},
  }),
  createStatusBarItem: () => ({ text: "", show: () => {}, hide: () => {}, dispose: () => {} }),
  createTreeView: () => ({ badge: undefined as unknown, dispose: () => {} }),
  showSaveDialog: async () => undefined,
  showInputBox: async () => undefined,
  withProgress: async (_o: unknown, task: (p: { report(): void }) => unknown) => task({ report: () => {} }),
  onDidChangeWindowState: noopEvent,
  onDidCloseTerminal: noopEvent,
  registerWebviewViewProvider: () => new Disposable(),
  registerFileDecorationProvider: () => new Disposable(),
  onDidChangeActiveTextEditor: noopEvent,
  onDidChangeTextEditorSelection: noopEvent,
  activeTextEditor: undefined as unknown,
  visibleTextEditors: [] as unknown[],
  tabGroups: { all: [] as unknown[] },
};

export const commands = {
  executeCommand: async (command: string, ...args: unknown[]) => {
    fake.commands.push({ command, args });
    return undefined;
  },
  registerCommand: () => new Disposable(),
};

export const languages = {
  registerCodeActionsProvider: () => new Disposable(),
  registerCodeLensProvider: () => new Disposable(),
  onDidChangeDiagnostics: noopEvent,
  getDiagnostics: () => [] as unknown[],
};

export const env = {
  openExternal: async () => true,
  appName: "test-host",
  uriScheme: "vscode",
  clipboard: { readText: async () => "", writeText: async () => {} },
};

export const extensions = { getExtension: () => undefined, onDidChange: noopEvent };

export const ExtensionMode = { Production: 1, Development: 2, Test: 3 } as const;
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 } as const;
export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 } as const;
export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2 } as const;
export const TextEditorRevealType = { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2 } as const;
export const StatusBarAlignment = { Left: 1, Right: 2 } as const;
export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 } as const;
export const CodeActionKind = { QuickFix: "quickfix" } as const;

export const SymbolKind: Record<string | number, string | number> = {};
[
  "File", "Module", "Namespace", "Package", "Class", "Method", "Property", "Field", "Constructor",
  "Enum", "Interface", "Function", "Variable", "Constant", "String", "Number", "Boolean", "Array",
  "Object", "Key", "Null", "EnumMember", "Struct", "Event", "Operator", "TypeParameter",
].forEach((n, i) => {
  SymbolKind[n] = i;
  SymbolKind[i] = n;
});

export class WorkspaceEdit {
  readonly ops: { kind: "replace" | "delete"; uri: unknown; range?: unknown; text?: string; options?: unknown }[] = [];
  replace(uri: unknown, range: unknown, text: string): void {
    this.ops.push({ kind: "replace", uri, range, text });
  }
  deleteFile(uri: unknown, options?: unknown): void {
    this.ops.push({ kind: "delete", uri, options });
  }
}

export class TabInputText {
  constructor(readonly uri: unknown) {}
}
export class TabInputTextDiff {
  constructor(readonly original: unknown, readonly modified: unknown) {}
}
export class ThemeIcon {
  constructor(readonly id: string, readonly color?: unknown) {}
}
export class ThemeColor {
  constructor(readonly id: string) {}
}
export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 } as const;
export class TreeItem {
  id?: string;
  description?: string;
  tooltip?: string;
  iconPath?: unknown;
  contextValue?: string;
  command?: unknown;
  constructor(readonly label: string, readonly collapsibleState?: number) {}
}
export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 } as const;
export class Position {
  constructor(readonly line: number, readonly character: number) {}
}
export class Range {
  readonly start: { line: number; character: number };
  readonly end: { line: number; character: number };
  constructor(sl: number | Position, sc: number | Position, el?: number, ec?: number) {
    if (typeof sl === "object" && typeof sc === "object") {
      this.start = sl;
      this.end = sc;
    } else {
      this.start = { line: sl as number, character: sc as number };
      this.end = { line: el ?? 0, character: ec ?? 0 };
    }
  }
}
export class Selection {
  constructor(readonly anchor: unknown, readonly active: unknown) {}
}
export class CodeAction {}
export class CodeLens {}
export const comments = {
  createCommentController: () => ({ commentingRangeProvider: undefined as unknown, options: undefined as unknown, dispose: () => {}, createCommentThread: () => ({ dispose: () => {} }) }),
};
export const CommentMode = { Editing: 0, Preview: 1 } as const;
export const CommentThreadCollapsibleState = { Collapsed: 0, Expanded: 1 } as const;
