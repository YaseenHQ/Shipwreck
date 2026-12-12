/**
 * IdeServicesPort: the IDE MCP server for agents, the editor context, code
 * notes and "Fix with agent", composed for the host.
 *
 * Nothing starts until it is used: the HTTP server binds on `ready()` or the
 * first `mcpServersFor`, the stdio socket on the first stdio session, and
 * the editor is watched only while `editorContext.setActive(true)`.
 */
import * as path from "node:path";
import * as vscode from "vscode";
import type { AgentCaps, ChangeTrackerPort, Clock, FixRequest, IdeServicesPort, McpServerSpec, NoteBatch } from "../protocol";
import { EditorContextSource } from "../editorContext";
import type { FileContext } from "../types";
import { FixWithAgentActions, fixRequest } from "../editorIntegration";
import { CodeNotes } from "./notes";
import { McpDispatcher, IDE_SERVER_NAME, systemClock } from "./protocol";
import { McpHttpServer } from "./server/http";
import { McpStdioServer } from "./server/stdio";
import { IDE_INSTRUCTIONS, createIdeTools } from "./tools/index";

export type McpTransportSetting = "auto" | "http" | "stdio";

export interface IdeServicesOptions {
  /** The extension's install folder (for `dist/ideBridge.js`). */
  extensionPath: string;
  version: string;
  changes?: Pick<ChangeTrackerPort, "touch" | "beforeWrite">;
  clock?: Clock;
  /** "Fix with <agent>" title. */
  agentName?: () => string;
  log?: (message: string) => void;
}

/**
 * Which IDE MCP server a session gets (pure, for tests): http when the
 * agent takes http and the setting allows it and the server is bound; else
 * stdio when the agent takes stdio and the setting allows it; else none.
 */
export function pickTransport(caps: Pick<AgentCaps, "mcpHttp" | "mcpStdio">, setting: McpTransportSetting, httpBound: boolean): "http" | "stdio" | "none" {
  if (caps.mcpHttp && setting !== "stdio" && httpBound) return "http";
  if (caps.mcpStdio && setting !== "http") return "stdio";
  return "none";
}

export class IdeServices implements IdeServicesPort, vscode.Disposable {
  private readonly dispatcher: McpDispatcher;
  private readonly http: McpHttpServer;
  private readonly stdio: McpStdioServer;
  private readonly context = new EditorContextSource();
  private readonly notes: CodeNotes;
  private readonly fixes = new vscode.EventEmitter<FixRequest>();
  private readonly disposables: vscode.Disposable[] = [];

  readonly editorContext: IdeServicesPort["editorContext"];
  readonly onNotesSubmitted: vscode.Event<NoteBatch>;
  readonly fixWithAgent = this.fixes.event;

  constructor(private readonly o: IdeServicesOptions) {
    let tools: ReturnType<typeof createIdeTools> | undefined;
    this.dispatcher = new McpDispatcher(
      () => (tools ??= createIdeTools({ changes: o.changes })),
      { name: "shipwreck-vscode-ide", version: o.version, instructions: IDE_INSTRUCTIONS },
      o.clock ?? systemClock,
    );
    this.http = new McpHttpServer(this.dispatcher, { log: o.log });
    this.stdio = new McpStdioServer(this.dispatcher, { bridgePath: path.join(o.extensionPath, "dist", "ideBridge.js"), log: o.log });
    this.notes = new CodeNotes();
    this.onNotesSubmitted = this.notes.onNotesSubmitted;
    this.editorContext = {
      setActive: (active) => this.context.setActive(active),
      onDidChange: this.context.onDidChange,
      capture: () => this.context.capture(),
    };
  }

  /** Binds the HTTP endpoint. Await before the first session so HTTP-capable agents need no bridge process. */
  async ready(): Promise<void> {
    if (this.setting() === "stdio" || !this.enabled()) return;
    try {
      await this.http.start();
    } catch (e) {
      this.o.log?.(`IDE MCP HTTP unavailable, using stdio: ${(e as Error).message}`);
    }
  }

  mcpServersFor(caps: AgentCaps, sessionId: string): McpServerSpec[] {
    if (!this.enabled()) return [];
    const setting = this.setting();
    const bound = this.http.port !== undefined;
    if (!bound && setting !== "stdio" && caps.mcpHttp) void this.ready();
    switch (pickTransport(caps, setting, bound)) {
      case "http":
        return [this.http.spec(sessionId)].filter((s) => s !== undefined);
      case "stdio":
        return [this.stdio.spec(sessionId)];
      case "none":
        return [];
    }
  }

  /** Registers the notes, fix and context commands and the quick fix. */
  register(): vscode.Disposable {
    this.disposables.push(
      vscode.commands.registerCommand("shipwreck.addNoteForAgent", (uri?: vscode.Uri, range?: vscode.Range) =>
        this.notes.add(uri instanceof vscode.Uri ? uri : undefined, range instanceof vscode.Range ? range : undefined),
      ),
      vscode.commands.registerCommand("shipwreck.sendNotes", (threadId?: string) =>
        this.notes.send(typeof threadId === "string" ? threadId : undefined),
      ),
      vscode.commands.registerCommand("shipwreck.fixWithAgent", (req?: FixRequest) => {
        const request = req ?? this.fixAtCursor();
        if (request) this.fixes.fire(request);
        else void vscode.window.showInformationMessage("No error or warning at the cursor.");
      }),
      vscode.languages.registerCodeActionsProvider(
        { scheme: "file" },
        new FixWithAgentActions(() => `Fix with ${this.o.agentName?.() ?? "Agent"}`),
        FixWithAgentActions.metadata,
      ),
    );
    return new vscode.Disposable(() => this.dispose());
  }

  /** Files whose diagnostics and git state the chat shows (attachment chips). */
  watchFiles(uris: readonly string[]): void {
    this.context.watch(uris);
  }

  /** Diagnostics and git state of one file, for an attachment chip. */
  fileContext(uri: string): FileContext {
    return this.context.fileContext(vscode.Uri.parse(uri));
  }

  /** Pending notes, for a badge or a "Send notes" button. */
  get pendingNotes(): number {
    return this.notes.pending;
  }

  private fixAtCursor(): FixRequest | undefined {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return undefined;
    const diags = vscode.languages
      .getDiagnostics(ed.document.uri)
      .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning && d.range.intersection(ed.selection) !== undefined);
    return diags.length ? fixRequest(ed.document.uri, ed.selection, diags) : undefined;
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration("shipwreck").get<boolean>("ideTools", true);
  }

  private setting(): McpTransportSetting {
    const v = vscode.workspace.getConfiguration("shipwreck").get<string>("ide.mcpTransport", "auto");
    return v === "http" || v === "stdio" ? v : "auto";
  }

  dispose(): void {
    this.disposables.splice(0).forEach((d) => d.dispose());
    this.http.dispose();
    this.stdio.dispose();
    this.context.dispose();
    this.notes.dispose();
    this.fixes.dispose();
  }
}

export { IDE_SERVER_NAME };
