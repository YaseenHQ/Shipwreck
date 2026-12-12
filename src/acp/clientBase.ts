/**
 * What the v1 and v2 clients share: event fan-out, exit detection, request
 * handler cancellation, tracing and the shutdown ladder.
 */
import type {
  AgentCaps,
  AgentClient,
  AgentExit,
  AuthMethod,
  AuthStatus,
  Disposable,
  DomainEvent,
  ProtocolVersion,
  TraceFrame,
  TraceLevel,
} from "../protocol";
import type { AgentProcess } from "./agentProcess";
import type { Channel } from "./channel";
import type { ClientTerminals } from "./terminals/clientTerminals";
import type { Tracer } from "./trace";

export class Emitter<T> {
  private readonly listeners = new Set<(e: T) => void>();
  on(cb: (e: T) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }
  fire(e: T): void {
    for (const cb of this.listeners) {
      try {
        cb(e);
      } catch {
        /* a listener's failure is its own */
      }
    }
  }
  get size(): number {
    return this.listeners.size;
  }
}

/** Everything a client needs from the launch: the stream, the process and the trace. */
export interface Wiring {
  channel: Channel;
  process?: AgentProcess;
  tracer: Tracer;
  /** Fires on every inbound frame; the pool's stalled-turn guard listens. */
  traffic: Emitter<void>;
}

/** Default grace between stdin EOF and the kill (`shutdown`). */
export const SHUTDOWN_GRACE_MS = 1500;
/** An agent that closed its output is stopped after this long if its process lingers. */
const ORPHANED_PROCESS_MS = 2000;

export abstract class BaseClient implements Partial<AgentClient> {
  abstract readonly protocol: ProtocolVersion;
  abstract readonly agentInfo: { name: string; version?: string; title?: string };
  abstract readonly caps: AgentCaps;
  abstract readonly authMethods: AuthMethod[];

  protected readonly events = new Emitter<DomainEvent>();
  protected readonly authEvents = new Emitter<AuthStatus>();
  /** Running client terminals changed (v1); they keep the agent busy. */
  protected readonly terminalEvents = new Emitter<number>();
  private readonly exitEvents = new Emitter<AgentExit>();
  private exitInfo: AgentExit | undefined;
  private shutdownRequested = false;
  private shuttingDown: Promise<void> | undefined;
  /** Abort controllers of pending agent requests (permission, elicitation), by session. */
  private readonly pendingAsks = new Map<string, Set<AbortController>>();
  protected terminals: ClientTerminals | undefined;

  constructor(protected readonly w: Wiring) {
    const proc = w.process;
    if (proc) {
      void proc.exited.then((e) => this.exited(e.code, e.signal));
      void w.channel.closed.then(() => {
        if (proc.hasExited) return;
        setTimeout(() => void proc.kill(), ORPHANED_PROCESS_MS).unref?.();
      });
    } else {
      void w.channel.closed.then(() => this.exited(null, null));
    }
  }

  get exitStatus(): AgentExit | undefined {
    return this.exitInfo;
  }

  onEvent(cb: (e: DomainEvent) => void): Disposable {
    return this.events.on(cb);
  }

  onAuthStatus(cb: (s: AuthStatus) => void): Disposable {
    return this.authEvents.on(cb);
  }

  onExit(cb: (e: AgentExit) => void): Disposable {
    if (this.exitInfo) {
      const info = this.exitInfo;
      queueMicrotask(() => cb(info));
      return { dispose: () => undefined };
    }
    return this.exitEvents.on(cb);
  }

  onTrace(cb: (f: TraceFrame) => void): Disposable {
    return this.w.tracer.on(cb);
  }

  setTrace(level: TraceLevel): void {
    this.w.tracer.setLevel(level);
  }

  /** Every inbound frame (for the idle pool's stalled-turn guard). */
  onTraffic(cb: () => void): Disposable {
    return this.w.traffic.on(cb);
  }

  onTerminalsRunning(cb: (running: number) => void): Disposable {
    return this.terminalEvents.on(cb);
  }

  /** v1 client terminals still running (they keep the agent busy). */
  get runningTerminals(): number {
    return this.terminals?.runningCount ?? 0;
  }

  protected emit(e: DomainEvent): void {
    this.events.fire(e);
  }

  /** A signal that aborts on `$/cancel_request` (via `signal`), session close or agent exit. */
  protected askSignal(sessionId: string | undefined, signal: AbortSignal): { signal: AbortSignal; done(): void } {
    const ac = new AbortController();
    const onAbort = () => ac.abort(signal.reason);
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    const key = sessionId ?? "";
    let set = this.pendingAsks.get(key);
    if (!set) this.pendingAsks.set(key, (set = new Set()));
    set.add(ac);
    if (this.exitInfo) ac.abort();
    return {
      signal: ac.signal,
      done: () => {
        signal.removeEventListener("abort", onAbort);
        set.delete(ac);
      },
    };
  }

  /** Dismiss the pending asks of a closed session. */
  protected abortAsks(sessionId?: string): void {
    const keys = sessionId === undefined ? [...this.pendingAsks.keys()] : [sessionId];
    for (const k of keys) {
      for (const ac of this.pendingAsks.get(k) ?? []) ac.abort();
      this.pendingAsks.delete(k);
    }
  }

  private exited(code: number | null, signal: string | null): void {
    if (this.exitInfo) return;
    const tail = this.w.process?.stderrTail();
    this.exitInfo = { code, signal, requested: this.shutdownRequested, ...(tail ? { stderrTail: tail } : {}) };
    this.abortAsks();
    this.onExited();
    void this.terminals?.dispose();
    this.exitEvents.fire(this.exitInfo);
  }

  /** The connection is gone; subclasses close their SDK connection. */
  protected abstract onExited(): void;

  /**
   * Stop the agent: EOF on stdin (ending every session), at most `graceMs`
   * for it to exit, then the process tree is killed, then the client
   * terminals. Resolves once the process exited.
   */
  shutdown(o?: { graceMs?: number }): Promise<void> {
    this.shuttingDown ??= (async () => {
      this.shutdownRequested = true;
      const grace = o?.graceMs ?? SHUTDOWN_GRACE_MS;
      const proc = this.w.process;
      // Not awaited: closing waits for queued frames to flush, which never
      // happens if the agent stopped reading. The grace period and the kill
      // below are what bound shutdown.
      void this.w.channel.end();
      if (proc) await proc.stop(grace);
      else await Promise.race([this.w.channel.closed, new Promise((r) => setTimeout(r, grace))]);
      await this.terminals?.dispose();
      // With a process, its exit already reported the real code; this covers in-memory transports.
      this.exited(null, null);
    })();
    return this.shuttingDown;
  }
}
