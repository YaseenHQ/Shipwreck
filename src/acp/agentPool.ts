/**
 * Live agents, at most `maxLive` (2) at once, each stopped when it has been
 * idle long enough (plan 8.3, L2/L3).
 *
 * - Nothing starts until `acquire` (the first intent signal); there are no
 *   probes and no spare sessions.
 * - Starting and stopping entries count towards `maxLive`. To make room, the
 *   least recently used idle agent is stopped first, and its stop is awaited.
 * - An agent is busy while any `retain` is held (a turn, a pending
 *   permission or elicitation, an auth flow, an install) or a v1 client
 *   terminal runs. When the last reason goes, one timer is armed:
 *   `idleShutdownMinutes` (default 10, 0 = never) while one of its threads
 *   is visible, else 2 min. An agent that cannot reopen sessions is never
 *   idle-stopped while visible.
 * - A turn with no wire traffic for 30 min is reported stalled and loses its
 *   retain, so it cannot pin the agent forever.
 * - One unref'd timer per entry; no interval. No timer is armed while no
 *   agent is live.
 * - A crash is reported with the restart backoff (0.5, 2, 8 s); restarting
 *   is the engine's decision.
 */
import type { AgentClient, AgentExit, Clock, Disposable } from "../protocol";

export const MAX_LIVE = 2;
export const DEFAULT_IDLE_MINUTES = 10;
export const HIDDEN_IDLE_MS = 2 * 60_000;
export const STALL_MS = 30 * 60_000;
export const RESTART_BACKOFF_MS = [500, 2000, 8000] as const;
/** A process that ran this long resets the crash backoff. */
const HEALTHY_UPTIME_MS = 60_000;

/** What the pool reads from a client beyond AgentClient (both v1 and v2 clients provide it). */
export type PooledClient = AgentClient & {
  onTraffic?(cb: () => void): Disposable;
  onTerminalsRunning?(cb: (running: number) => void): Disposable;
};

export type PoolEvent =
  | { type: "started"; agentId: string }
  | { type: "stopped"; agentId: string; reason: "idle" | "evicted" | "requested" | "disposed" }
  | { type: "crashed"; agentId: string; exit: AgentExit; attempt: number; restartInMs: number }
  | { type: "stalled"; agentId: string };

export interface PoolOptions {
  start(agentId: string): Promise<PooledClient>;
  maxLive?: number;
  /** Read on every arm, so a settings change applies to the next idle period. */
  idleShutdownMinutes?: () => number;
  /** An open panel or the sidebar shows one of the agent's threads. */
  isVisible?: (agentId: string) => boolean;
  clock?: Clock;
  stallMs?: number;
  graceMs?: number;
}

interface Entry {
  agentId: string;
  state: "starting" | "running" | "stopping";
  starting?: Promise<PooledClient>;
  stopping?: Promise<void>;
  client?: PooledClient;
  startedAt: number;
  lastUsed: number;
  retains: Map<number, string>;
  terminals: number;
  lastTraffic: number;
  idleTimer?: Disposable;
  stallTimer?: Disposable;
  subs: Disposable[];
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => {
    const t = setTimeout(cb, ms);
    t.unref?.();
    return { dispose: () => clearTimeout(t) };
  },
};

export class AgentPool {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(e: PoolEvent) => void>();
  private readonly crashes = new Map<string, number>();
  private readonly clock: Clock;
  private nextRetain = 0;
  private disposed = false;

  constructor(private readonly o: PoolOptions) {
    this.clock = o.clock ?? realClock;
  }

  onEvent(cb: (e: PoolEvent) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }

  private fire(e: PoolEvent): void {
    for (const cb of this.listeners) cb(e);
  }

  /** Entries that count towards `maxLive`: starting, running and stopping. */
  get liveCount(): number {
    return this.entries.size;
  }

  /** The running client, without starting one. */
  get(agentId: string): PooledClient | undefined {
    const e = this.entries.get(agentId);
    return e?.state === "running" ? e.client : undefined;
  }

  /** The agent's client, starting it if needed. Concurrent calls share one start. */
  async acquire(agentId: string): Promise<PooledClient> {
    if (this.disposed) throw new Error("The agent pool is disposed");
    const e = this.entries.get(agentId);
    if (e?.state === "running" && e.client) {
      e.lastUsed = this.clock.now();
      this.armIdle(e);
      return e.client;
    }
    if (e?.state === "starting" && e.starting) return e.starting;
    if (e?.state === "stopping") {
      await e.stopping;
      return this.acquire(agentId);
    }
    return this.startEntry(agentId);
  }

  private async makeRoom(agentId: string): Promise<void> {
    const max = this.o.maxLive ?? MAX_LIVE;
    const others = () => [...this.entries.values()].filter((x) => x.agentId !== agentId);
    while (others().length >= max) {
      const stopping = others().find((x) => x.state === "stopping");
      if (stopping) {
        await stopping.stopping;
        continue;
      }
      const idle = others()
        .filter((x) => x.state === "running" && !this.busy(x))
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      // Busy agents are never stopped to make room.
      if (!idle) return;
      await this.stopEntry(idle, "evicted");
    }
  }

  private startEntry(agentId: string): Promise<PooledClient> {
    const now = this.clock.now();
    const e: Entry = {
      agentId,
      state: "starting",
      startedAt: now,
      lastUsed: now,
      retains: new Map(),
      terminals: 0,
      lastTraffic: now,
      subs: [],
    };
    this.entries.set(agentId, e);
    // Registered before making room, so concurrent acquires share this start.
    e.starting = this.makeRoom(agentId).then(() => this.o.start(agentId)).then(
      (client) => {
        if (this.entries.get(agentId) !== e || this.disposed) {
          void client.shutdown({ graceMs: this.o.graceMs });
          throw new Error("The agent was stopped while starting");
        }
        e.client = client;
        e.state = "running";
        e.starting = undefined;
        e.startedAt = this.clock.now();
        e.subs.push(client.onExit((x) => this.exited(e, x)));
        if (client.onTraffic) e.subs.push(client.onTraffic(() => (e.lastTraffic = this.clock.now())));
        if (client.onTerminalsRunning) {
          e.subs.push(
            client.onTerminalsRunning((n) => {
              e.terminals = n;
              this.update(e);
            }),
          );
        }
        this.fire({ type: "started", agentId });
        this.update(e);
        return client;
      },
      (err: unknown) => {
        if (this.entries.get(agentId) === e) this.entries.delete(agentId);
        throw err;
      },
    );
    return e.starting;
  }

  /** Keep the agent alive for `reason` until the returned handle is disposed. */
  retain(agentId: string, reason: string): Disposable {
    const e = this.entries.get(agentId);
    if (!e || e.state === "stopping") return { dispose: () => undefined };
    const id = ++this.nextRetain;
    e.retains.set(id, reason);
    e.lastUsed = this.clock.now();
    if (isTurn(reason)) e.lastTraffic = this.clock.now();
    this.update(e);
    return {
      dispose: () => {
        if (!e.retains.delete(id)) return;
        e.lastUsed = this.clock.now();
        this.update(e);
      },
    };
  }

  /** Visibility or the idle setting changed: re-arm the idle timers. */
  refresh(agentId?: string): void {
    for (const e of this.entries.values()) if (!agentId || e.agentId === agentId) this.update(e);
  }

  async stop(agentId: string): Promise<void> {
    const e = this.entries.get(agentId);
    if (!e) return;
    if (e.state === "starting") await e.starting?.catch(() => undefined);
    await this.stopEntry(e, "requested");
  }

  /** Stop every agent in parallel; `graceMs` overrides the pool's grace before the kill. */
  async dispose(o?: { graceMs?: number }): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.entries.values()].map(async (e) => {
      if (e.state === "starting") await e.starting?.catch(() => undefined);
      await this.stopEntry(e, "disposed", o?.graceMs);
    }));
  }

  private busy(e: Entry): boolean {
    return e.retains.size > 0 || e.terminals > 0;
  }

  private update(e: Entry): void {
    if (e.state !== "running") return;
    this.armStall(e);
    this.armIdle(e);
  }

  private armIdle(e: Entry): void {
    e.idleTimer?.dispose();
    e.idleTimer = undefined;
    if (e.state !== "running" || this.busy(e)) return;
    const visible = this.o.isVisible?.(e.agentId) ?? false;
    if (visible && e.client && !e.client.caps.resume) return;
    const minutes = this.o.idleShutdownMinutes?.() ?? DEFAULT_IDLE_MINUTES;
    if (minutes <= 0) return;
    const ms = visible ? minutes * 60_000 : HIDDEN_IDLE_MS;
    e.idleTimer = this.clock.setTimeout(() => {
      e.idleTimer = undefined;
      if (this.entries.get(e.agentId) === e && e.state === "running" && !this.busy(e)) void this.stopEntry(e, "idle");
    }, ms);
  }

  private armStall(e: Entry): void {
    const turns = [...e.retains.values()].some(isTurn);
    if (!turns) {
      e.stallTimer?.dispose();
      e.stallTimer = undefined;
      return;
    }
    if (e.stallTimer) return;
    const stallMs = this.o.stallMs ?? STALL_MS;
    const check = () => {
      e.stallTimer = undefined;
      if (this.entries.get(e.agentId) !== e || e.state !== "running") return;
      const quiet = this.clock.now() - e.lastTraffic;
      if (quiet < stallMs) {
        e.stallTimer = this.clock.setTimeout(check, stallMs - quiet);
        return;
      }
      for (const [id, reason] of e.retains) if (isTurn(reason)) e.retains.delete(id);
      this.fire({ type: "stalled", agentId: e.agentId });
      this.update(e);
    };
    e.stallTimer = this.clock.setTimeout(check, Math.max(0, stallMs - (this.clock.now() - e.lastTraffic)));
  }

  private stopEntry(e: Entry, reason: "idle" | "evicted" | "requested" | "disposed", graceMs = this.o.graceMs): Promise<void> {
    if (e.stopping) return e.stopping;
    e.state = "stopping";
    e.idleTimer?.dispose();
    e.stallTimer?.dispose();
    e.stopping = (async () => {
      try {
        await e.client?.shutdown({ graceMs });
      } finally {
        for (const s of e.subs) s.dispose();
        if (this.entries.get(e.agentId) === e) this.entries.delete(e.agentId);
        this.fire({ type: "stopped", agentId: e.agentId, reason });
      }
    })();
    return e.stopping;
  }

  private exited(e: Entry, exit: AgentExit): void {
    if (e.state === "stopping" || exit.requested) return;
    e.idleTimer?.dispose();
    e.stallTimer?.dispose();
    for (const s of e.subs) s.dispose();
    if (this.entries.get(e.agentId) === e) this.entries.delete(e.agentId);
    const healthy = this.clock.now() - e.startedAt >= HEALTHY_UPTIME_MS;
    const attempt = healthy ? 1 : (this.crashes.get(e.agentId) ?? 0) + 1;
    this.crashes.set(e.agentId, attempt);
    const restartInMs = RESTART_BACKOFF_MS[Math.min(attempt, RESTART_BACKOFF_MS.length) - 1];
    this.fire({ type: "crashed", agentId: e.agentId, exit, attempt, restartInMs });
  }
}

const isTurn = (reason: string) => reason === "turn" || reason.startsWith("turn:");
