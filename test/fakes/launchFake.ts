/**
 * A launcher wired to the in-memory fake agent: no process, the real
 * negotiation, SDK clients and event mapping.
 */
import type * as acp from "@agentclientprotocol/sdk";
import type {
  AgentClient,
  AgentProfile,
  ClientHandlers,
  Clock,
  DomainEvent,
  LaunchSpec,
  ProfileCachePort,
} from "../../src/protocol";
import { createAgentLauncher } from "../../src/acp/launcher";
import type { ClientFs } from "../../src/acp/v1/client";
import { memoryPair } from "../helpers/memoryPair";
import { fakeAgent, type FakeOptions } from "./fakeAgent";

export class MemoryProfiles implements ProfileCachePort {
  readonly map = new Map<string, AgentProfile>();
  get(key: string) {
    return this.map.get(key);
  }
  set(key: string, p: AgentProfile) {
    this.map.set(key, p);
    return Promise.resolve();
  }
  delete(key: string) {
    this.map.delete(key);
    return Promise.resolve();
  }
}

export const SPEC: LaunchSpec = { command: "/fake/agent", args: [], agentId: "fake", version: "1.0.0" };

/** Handlers that allow everything (first option) and accept every form. */
export const allowAll: ClientHandlers = {
  requestPermission: (req) => Promise.resolve({ outcome: "selected", optionId: req.options[0].optionId }),
  elicit: () => Promise.resolve({ action: "accept", content: { name: "x" } }),
};

export interface FakeLaunch {
  stats: ReturnType<typeof fakeAgent>["stats"];
  profiles: MemoryProfiles;
  spawns: number;
  /** `initialize` requests the client sent, over every spawn. */
  initializes: number;
  launch(h?: ClientHandlers, o?: { initTimeoutMs?: number }): Promise<AgentClient>;
}

export function fakeLaunch(
  o: FakeOptions & { fs?: ClientFs; clock?: Clock; profiles?: MemoryProfiles; transport?: () => acp.Stream } = {},
): FakeLaunch {
  const fake = fakeAgent(o);
  const r: FakeLaunch = {
    stats: fake.stats,
    profiles: o.profiles ?? new MemoryProfiles(),
    spawns: 0,
    initializes: 0,
    launch: (h = allowAll, lo) => launcher.launch(SPEC, "/w", h, lo),
  };
  const launcher = createAgentLauncher({
    clientInfo: { name: "shipwreck-test", version: "0.0.0" },
    profiles: r.profiles,
    fs: o.fs,
    clock: o.clock,
    transport: () => {
      r.spawns++;
      if (o.transport) return { stream: o.transport() };
      const [client, agent] = memoryPair();
      fake.connect(agent);
      return { stream: client };
    },
    onFrame: (dir, m) => {
      if (dir === "out" && (m as { method?: string }).method === "initialize") r.initializes++;
    },
  });
  return r;
}

/** Collect a client's events; `until` resolves when a matching event arrives. */
export function record(client: AgentClient) {
  const events: DomainEvent[] = [];
  const waiters: { pred: (e: DomainEvent) => boolean; resolve: (e: DomainEvent) => void }[] = [];
  client.onEvent((e) => {
    events.push(e);
    for (const w of [...waiters]) {
      if (w.pred(e)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(e);
      }
    }
  });
  function until<T extends DomainEvent = DomainEvent>(pred: (e: DomainEvent) => boolean): Promise<T> {
    const hit = events.find(pred);
    if (hit) return Promise.resolve(hit as T);
    return new Promise((resolve) => waiters.push({ pred, resolve: (e) => resolve(e as T) }));
  }
  return {
    events,
    until,
    /** Resolves on the turn's idle state, after `from` events. */
    idle(sessionId: string, from = 0) {
      return until<Extract<DomainEvent, { t: "state" }>>(
        (e) => e.t === "state" && e.sessionId === sessionId && e.state === "idle" && events.indexOf(e) >= from,
      );
    },
  };
}
