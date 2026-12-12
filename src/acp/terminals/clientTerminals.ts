/**
 * Client-side terminals for ACP v1 (`terminal/*`). v2 has none: there,
 * terminals belong to the agent and are display-only.
 *
 * - Commands resolve on PATH only, never in the working directory, and run
 *   contained (see agentProcess.ts) with no stdin.
 * - Output is kept in a byte ring per terminal; display text streams out as
 *   `terminal.update` / `terminal.chunk` events, the same shapes v2
 *   terminals use, so the UI has one terminal model. No VS Code terminal is
 *   created; the host shows one only when the user asks.
 * - Terminals belong to their session: cancel, session close and agent stop
 *   kill them.
 */
import * as path from "path";
import { randomUUID } from "crypto";
import type { DomainEvent } from "../../protocol";
import { AgentProcess, findOnPath, type ProcessExit } from "../agentProcess";
import { TerminalDecoder } from "../decode";
import { ByteRing } from "./ring";

const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;

export interface ClientTerminalOptions {
  emit(e: DomainEvent): void;
  /** Called whenever the number of running terminals changes. */
  onRunningChange?(running: number): void;
  launcher?: string | null;
  /** `terminal/wait_for_exit` fails after this long; 0 waits forever. */
  waitTimeoutMs?: number;
}

interface Term {
  id: string;
  sessionId: string;
  proc: AgentProcess;
  ring: ByteRing;
  exit?: { exitCode: number | null; signal: string | null };
}

export class ClientTerminals {
  private readonly terms = new Map<string, Term>();
  private running = 0;

  constructor(private readonly o: ClientTerminalOptions) {}

  get runningCount(): number {
    return this.running;
  }

  create(p: {
    sessionId: string;
    command: string;
    args?: string[] | null;
    env?: { name: string; value: string }[] | null;
    cwd?: string | null;
    outputByteLimit?: number | null;
  }, sessionCwd?: string): { terminalId: string } {
    const id = `term-${randomUUID()}`;
    const env = Object.fromEntries((p.env ?? []).map((e) => [e.name, e.value]));
    const base = sessionCwd ?? process.cwd();
    const cwd = p.cwd ? path.resolve(base, p.cwd) : base;
    let command = p.command;
    let args = p.args ?? [];
    // A whole command line in `command` (no args, not on PATH) runs through the shell.
    const first = command.trim().split(/\s+/)[0] ?? "";
    if (!args.length && /\s/.test(command.trim()) && !/[\\/]/.test(first) && findOnPath(first, { ...process.env, ...env })) {
      if (process.platform === "win32") {
        args = ["/d", "/s", "/c", command];
        command = process.env.ComSpec || "cmd.exe";
      } else {
        args = ["-c", command];
        command = "/bin/sh";
      }
    }
    const proc = new AgentProcess(command, args, { cwd, env, stdin: "ignore", launcher: this.o.launcher });
    const t: Term = { id, sessionId: p.sessionId, proc, ring: new ByteRing(Math.max(0, p.outputByteLimit ?? DEFAULT_OUTPUT_LIMIT)) };
    this.terms.set(id, t);
    this.setRunning(+1);
    const label = [p.command, ...(p.args ?? [])].join(" ");
    this.o.emit({ t: "terminal.update", sessionId: t.sessionId, terminalId: id, patch: { command: label, cwd, canCancel: false } });
    for (const stream of [proc.stdout, proc.stderr]) {
      const decoder = new TerminalDecoder();
      stream.on("data", (b: Buffer) => {
        t.ring.append(b);
        const text = decoder.bytes(b);
        if (text) this.o.emit({ t: "terminal.chunk", sessionId: t.sessionId, terminalId: id, text });
      });
      stream.on("end", () => {
        const tail = decoder.flush();
        if (tail) this.o.emit({ t: "terminal.chunk", sessionId: t.sessionId, terminalId: id, text: tail });
      });
    }
    void proc.exited.then((e: ProcessExit) => {
      t.exit = { exitCode: e.code, signal: e.signal };
      this.setRunning(-1);
      this.o.emit({ t: "terminal.update", sessionId: t.sessionId, terminalId: id, patch: { exitStatus: t.exit } });
    });
    return { terminalId: id };
  }

  private setRunning(delta: number): void {
    this.running += delta;
    this.o.onRunningChange?.(this.running);
  }

  private get(id: string): Term {
    const t = this.terms.get(id);
    if (!t) throw new Error(`Terminal ${id} not found or released`);
    return t;
  }

  output(id: string): { output: string; truncated: boolean; exitStatus: { exitCode: number | null; signal: string | null } | null } {
    const t = this.get(id);
    return { output: t.ring.text(), truncated: t.ring.truncated, exitStatus: t.exit ?? null };
  }

  async waitForExit(id: string): Promise<{ exitCode: number | null; signal: string | null }> {
    const t = this.get(id);
    const wait = this.o.waitTimeoutMs ?? 0;
    if (!wait) {
      await t.proc.exited;
      return t.exit ?? { exitCode: null, signal: null };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`terminal ${id} did not exit within ${wait} ms`)), wait);
    });
    try {
      await Promise.race([t.proc.exited, timeout]);
      return t.exit ?? { exitCode: null, signal: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async kill(id: string): Promise<void> {
    await this.get(id).proc.kill();
  }

  async release(id: string): Promise<void> {
    const t = this.terms.get(id);
    if (!t) return;
    this.terms.delete(id);
    if (!t.proc.hasExited) await t.proc.kill();
  }

  /** Cancel or session close: the session's terminals end with it. */
  async killSession(sessionId: string): Promise<void> {
    await Promise.all([...this.terms.values()].filter((t) => t.sessionId === sessionId && !t.proc.hasExited).map((t) => t.proc.kill()));
  }

  async dispose(): Promise<void> {
    const all = [...this.terms.values()];
    this.terms.clear();
    await Promise.all(all.filter((t) => !t.proc.hasExited).map((t) => t.proc.kill()));
  }
}
