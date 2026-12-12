/**
 * `AgentLauncher`: spawn once, negotiate (negotiate.ts), save the profile.
 *
 * Tests and the bench replace the process with `transport` (an in-memory
 * stream pair, or a spawned fake); deadlines run on the injectable clock,
 * so a 30 s initialize deadline is tested without waiting 30 s.
 */
import { Readable, Writable } from "stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentClient,
  AgentLauncher,
  ClientHandlers,
  Clock,
  LaunchSpec,
  ProfileCachePort,
  ProtocolVersion,
} from "../protocol";
import { AgentProcess } from "./agentProcess";
import { Channel, type Message } from "./channel";
import { Emitter, type Wiring } from "./clientBase";
import { negotiate, type Negotiator } from "./negotiate";
import { Tracer } from "./trace";
import { type ClientFs, V1Client } from "./v1/client";
import { V2Client } from "./v2/client";

export const INIT_TIMEOUT_MS = 30_000;
export const START_TIMEOUT_MS = 10_000;

export interface Transport {
  stream: acp.Stream;
  process?: AgentProcess;
  /** Resolves when the process started; rejects when it could not. */
  started?: Promise<void>;
}

export interface LauncherDeps {
  clientInfo: { name: string; title?: string; version: string };
  profiles?: ProfileCachePort;
  /** Serves v1 `fs/*`; without it the capability is not advertised. */
  fs?: ClientFs;
  /** `shipwreck-launch.exe`; default: next to the bundle when present. */
  launcherExe?: string | null;
  /** Node preload that exits when the client goes away. */
  watchdog?: string;
  /** v1 `terminal/wait_for_exit` limit (ms); 0 waits forever. */
  terminalWaitTimeoutMs?: number;
  clock?: Clock;
  /** Test and bench seam: how a launch gets its stream. */
  transport?: (spec: LaunchSpec, cwd: string) => Transport;
  /** Every frame of every launch, negotiation included (bench and tests count initializes). */
  onFrame?: (dir: "in" | "out", m: Message) => void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => {
    const t = setTimeout(cb, ms);
    t.unref?.();
    return { dispose: () => clearTimeout(t) };
  },
};

export function spawnTransport(spec: LaunchSpec, cwd: string, deps: Pick<LauncherDeps, "launcherExe" | "watchdog">): Transport {
  const proc = new AgentProcess(spec.command, spec.args, { cwd, env: spec.env, launcher: deps.launcherExe, watchdog: deps.watchdog });
  const stream = acp.ndJsonStream(
    Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
  );
  return { stream, process: proc, started: proc.spawned };
}

const profileKey = (spec: LaunchSpec) => (spec.agentId && spec.version ? `${spec.agentId}@${spec.version}` : undefined);

function deadline(clock: Clock, ms: number, message: string): { signal: AbortSignal; dispose(): void } {
  const ac = new AbortController();
  const timer = clock.setTimeout(() => ac.abort(Object.assign(new Error(message), { name: "TimeoutError" })), ms);
  return { signal: ac.signal, dispose: () => timer.dispose() };
}

function withAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export function createAgentLauncher(deps: LauncherDeps): AgentLauncher {
  const clock = deps.clock ?? realClock;
  const open = (spec: LaunchSpec, cwd: string): Wiring => {
    const t = deps.transport ? deps.transport(spec, cwd) : spawnTransport(spec, cwd, deps);
    const tracer = new Tracer(undefined, () => clock.now());
    const traffic = new Emitter<void>();
    const channel = new Channel(t.stream, (dir, m) => {
      tracer.record(dir, m);
      if (dir === "in") traffic.fire();
      deps.onFrame?.(dir, m);
    });
    return { channel, process: t.process, tracer, traffic, started: t.started } as Wiring & { started?: Promise<void> };
  };

  return {
    async launch(spec, cwd, h: ClientHandlers, o) {
      const initTimeoutMs = o?.initTimeoutMs ?? INIT_TIMEOUT_MS;
      const startTimeoutMs = o?.startTimeoutMs ?? START_TIMEOUT_MS;
      const key = profileKey(spec);
      const cached: ProtocolVersion | undefined = key ? deps.profiles?.get(key)?.protocol : undefined;
      const opened: Wiring[] = [];
      const wire = async (): Promise<Wiring> => {
        const w = open(spec, cwd) as Wiring & { started?: Promise<void> };
        opened.push(w);
        if (w.started) {
          const start = deadline(clock, startTimeoutMs, `${spec.command} did not start within ${startTimeoutMs} ms`);
          try {
            await withAbort(w.started, start.signal);
          } finally {
            start.dispose();
          }
        }
        return w;
      };
      const init = deadline(clock, initTimeoutMs, `The agent did not answer initialize within ${Math.round(initTimeoutMs / 1000)} s`);
      const negotiator = (w: Wiring): Negotiator<AgentClient> => ({
        channel: w.channel,
        clientInfo: deps.clientInfo,
        fs: !!deps.fs,
        signal: init.signal,
        v2: (signal) => V2Client.connect(w, h, { clientInfo: deps.clientInfo, signal }),
        v1: (initialized, signal) =>
          V1Client.connect(w, h, {
            clientInfo: deps.clientInfo,
            fs: deps.fs,
            launcher: deps.launcherExe,
            terminalWaitTimeoutMs: deps.terminalWaitTimeoutMs,
            initialized,
            signal,
          }),
        respawn: async () => {
          await stop(w);
          const next = await wire();
          return { ...negotiator(next), respawn: undefined };
        },
        forgetProfile: () => {
          if (key) void deps.profiles?.delete(key);
        },
      });
      try {
        const w = await wire();
        const { client, protocol } = await withAbort(negotiate(negotiator(w), cached), init.signal);
        if (key && deps.profiles) {
          const prev = deps.profiles.get(key);
          void deps.profiles.set(key, { ...prev, protocol, caps: client.caps, authMethods: client.authMethods, checkedAt: clock.now() });
        }
        return client;
      } catch (e) {
        await Promise.all(opened.map(stop));
        throw withStderr(e, opened[opened.length - 1]);
      } finally {
        init.dispose();
      }
    },
  };
}

async function stop(w: Wiring): Promise<void> {
  // Not awaited: a stuck agent never drains queued frames; the kill ends it.
  void w.channel.end();
  if (w.process) await w.process.kill();
}

/** Attach the agent's last stderr lines: "exited" alone tells the user nothing. */
function withStderr(e: unknown, w: Wiring | undefined): unknown {
  const tail = w?.process?.stderrTail();
  if (!tail || !(e instanceof Error)) return e;
  return Object.assign(e, { stderrTail: tail });
}
