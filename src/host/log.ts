/**
 * Logging: the "Shipwreck" log channel, and the ACP traffic log fed by each
 * agent's trace frames at the `shipwreck.trace` level. The traffic log keeps
 * the last frames in memory so `shipwreck.saveAcpTrace` can write them as
 * trace events (`.jsons`, one JSON object per line).
 */

import * as vscode from "vscode";
import type { AgentClient, Disposable, TraceFrame, TraceLevel } from "../protocol";

const KEEP_FRAMES = 5_000;

export interface Log {
  info(message: string): void;
  warn(message: string, err?: unknown): void;
  error(message: string, err?: unknown): void;
  show(): void;
}

type Channel = vscode.OutputChannel & Partial<Pick<vscode.LogOutputChannel, "info" | "warn" | "error">>;

export function createLog(): Log & vscode.Disposable {
  let channel: Channel | undefined;
  const ch = (): Channel => (channel ??= vscode.window.createOutputChannel("Shipwreck", { log: true }) as Channel);
  const line = (level: "info" | "warn" | "error", message: string, err?: unknown) => {
    const text = err instanceof Error && err.message !== message ? `${message}: ${err.message}` : message;
    const c = ch();
    if (c[level]) c[level](text);
    else c.appendLine(`[${level}] ${text}`);
  };
  return {
    info: (m) => line("info", m),
    warn: (m, e) => line("warn", m, e),
    error: (m, e) => line("error", m, e),
    show: () => ch().show(true),
    dispose: () => channel?.dispose(),
  };
}

const redactUrl = (s: string): string => s.replace(/\/\/[^/@\s]+@/g, "//***@").replace(/([?&](?:token|key|secret|password|auth)[^=]*=)[^&\s"]+/gi, "$1***");

/** Values of env and header lists, and credentials in URLs, never leave the machine in a trace. */
export function redactFrame(body: unknown): unknown {
  if (typeof body === "string") return redactUrl(body);
  if (Array.isArray(body)) return body.map(redactFrame);
  if (!body || typeof body !== "object") return body;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if ((k === "env" || k === "headers") && Array.isArray(v)) {
      out[k] = v.map((x: unknown) => (x && typeof x === "object" && "name" in x ? { name: (x as { name: unknown }).name, value: "***" } : "***"));
    } else if ((k === "env" || k === "headers") && v && typeof v === "object") {
      out[k] = Object.fromEntries(Object.keys(v).map((n) => [n, "***"]));
    } else {
      out[k] = redactFrame(v);
    }
  }
  return out;
}

interface Kept extends TraceFrame {
  agent: string;
}

export class AcpTraffic implements vscode.Disposable {
  private channel: vscode.OutputChannel | undefined;
  private readonly frames: Kept[] = [];
  private readonly clients = new Map<AgentClient, { agentId: string; sub: Disposable }>();

  constructor(private readonly level: () => TraceLevel) {}

  /** A client started: follow its traffic at the current level. */
  watch(agentId: string, client: AgentClient): void {
    if (this.clients.has(client)) return;
    client.setTrace(this.level());
    const sub = client.onTrace((f) => this.record(agentId, f));
    this.clients.set(client, { agentId, sub });
    const exit = client.onExit(() => {
      exit.dispose();
      this.clients.get(client)?.sub.dispose();
      this.clients.delete(client);
    });
  }

  /** The `shipwreck.trace` setting changed. */
  levelChanged(): void {
    const level = this.level();
    for (const c of this.clients.keys()) c.setTrace(level);
  }

  show(): void {
    this.out().show(true);
  }

  /** Trace events for the frames kept, oldest first. */
  events(): string {
    return this.frames
      .map((f) =>
        JSON.stringify({
          type: f.kind === "error" ? "response" : f.kind,
          ts: f.ts,
          from: f.dir === "out" ? "client" : f.agent,
          to: f.dir === "out" ? f.agent : "client",
          ...(f.method ? { method: f.method } : {}),
          ...(f.id !== undefined ? { id: f.id } : {}),
          ...(f.session ? { session: f.session } : {}),
          ...(f.protocol ? { protocol: f.protocol } : {}),
          ...(f.body !== undefined ? { message: redactFrame(f.body) } : {}),
        }),
      )
      .join("\n");
  }

  get size(): number {
    return this.frames.length;
  }

  private record(agent: string, f: TraceFrame): void {
    this.frames.push({ ...f, agent });
    if (this.frames.length > KEEP_FRAMES) this.frames.splice(0, this.frames.length - KEEP_FRAMES);
    const head = `${new Date(f.ts).toISOString()} ${f.dir === "out" ? "→" : "←"} ${agent} ${f.kind}${f.method ? ` ${f.method}` : ""}${f.id !== undefined ? ` #${f.id}` : ""}`;
    this.out().appendLine(f.body === undefined ? head : `${head} ${JSON.stringify(redactFrame(f.body))}`);
  }

  private out(): vscode.OutputChannel {
    return (this.channel ??= vscode.window.createOutputChannel("Shipwreck: ACP traffic"));
  }

  dispose(): void {
    for (const c of this.clients.values()) c.sub.dispose();
    this.clients.clear();
    this.channel?.dispose();
  }
}

/** Ask where to save the kept traffic and write it. */
export async function saveTrace(traffic: AcpTraffic): Promise<void> {
  if (!traffic.size) {
    void vscode.window.showInformationMessage('No ACP traffic recorded yet. Set "shipwreck.trace" to "messages" or "verbose" first.');
    return;
  }
  const uri = await vscode.window.showSaveDialog({ filters: { "Trace events": ["jsons"] }, saveLabel: "Save ACP trace" });
  if (!uri) return;
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(traffic.events() + "\n"));
  void vscode.window.showInformationMessage(`Saved ${traffic.size} frames.`);
}
