import { describe, expect, it } from "vitest";
import type { AgentCaps } from "../../src/protocol";
import { FakeClock } from "../helpers/fakeClock";
import { memoryPair } from "../helpers/memoryPair";
import { fakeLaunch, MemoryProfiles, SPEC } from "../fakes/launchFake";

const KEY = `${SPEC.agentId}@${SPEC.version}`;
const caps = {} as AgentCaps;
const cachedAs = (protocol: 1 | 2) => {
  const p = new MemoryProfiles();
  void p.set(KEY, { protocol, caps, authMethods: [], checkedAt: 0 });
  return p;
};

describe("negotiation (one spawn, v2 first, v1 only as fallback)", () => {
  it("selects v2 from a v1+v2 agent with 1 spawn and at most 2 initializes", async () => {
    const f = fakeLaunch();
    const client = await f.launch();
    expect(client.protocol).toBe(2);
    expect(f.spawns).toBe(1);
    expect(f.initializes).toBeLessThanOrEqual(2);
    expect(f.profiles.get(KEY)?.protocol).toBe(2);
  });

  it("selects v1 from a v1-only agent with 1 spawn and 1 initialize", async () => {
    const f = fakeLaunch({ versions: [1] });
    const client = await f.launch();
    expect(client.protocol).toBe(1);
    expect([f.spawns, f.initializes]).toEqual([1, 1]);
  });

  it.each([
    ["-32022", { error: -32022 }],
    ["-32602", { error: -32602 }],
    ["an unparseable result", "unparseable" as const],
  ])("falls back to v1 on the same process after %s", async (_name, firstInit) => {
    const f = fakeLaunch({ firstInit });
    const client = await f.launch();
    expect(client.protocol).toBe(1);
    expect(f.spawns).toBe(1);
    // The v1 client works on the stream the probe used.
    const s = await client.newSession({ cwd: "/w", mcpServers: [] });
    expect(s.sessionId).toBeTruthy();
  });

  it("surfaces an auth error without falling back", async () => {
    const f = fakeLaunch({ firstInit: { error: -32000 } });
    await expect(f.launch()).rejects.toMatchObject({ code: -32000 });
    expect([f.spawns, f.initializes]).toEqual([1, 1]);
  });

  it("refuses a protocol version it does not speak", async () => {
    const f = fakeLaunch({ firstInit: { version: 3 } });
    await expect(f.launch()).rejects.toThrow(/version 3/);
    expect(f.spawns).toBe(1);
  });

  it("takes 1 initialize for a cached v2 agent", async () => {
    const f = fakeLaunch({ profiles: cachedAs(2) });
    const client = await f.launch();
    expect([client.protocol, f.spawns, f.initializes]).toEqual([2, 1, 1]);
  });

  it("takes 1 initialize for a cached v1 agent (O6)", async () => {
    const f = fakeLaunch({ versions: [1], profiles: cachedAs(1) });
    const client = await f.launch();
    expect([client.protocol, f.spawns, f.initializes]).toEqual([1, 1, 1]);
  });

  it("moves an upgraded agent from v1 to v2 and updates the profile", async () => {
    const f = fakeLaunch({ profiles: cachedAs(1) });
    const client = await f.launch();
    expect(client.protocol).toBe(2);
    expect(f.profiles.get(KEY)?.protocol).toBe(2);
  });

  it("re-probes on the same process when a cached v2 agent was downgraded", async () => {
    const f = fakeLaunch({ versions: [1], profiles: cachedAs(2) });
    const client = await f.launch();
    expect([client.protocol, f.spawns]).toEqual([1, 1]);
    expect(f.profiles.get(KEY)?.protocol).toBe(1);
  });

  it("fails at the initialize deadline without waiting for it in real time", async () => {
    const clock = new FakeClock();
    // An agent that reads but never answers.
    const f = fakeLaunch({
      clock,
      transport: () => {
        const [client, agent] = memoryPair();
        void agent.readable.pipeTo(new WritableStream());
        return client;
      },
    });
    const launching = f.launch(undefined, { initTimeoutMs: 30_000 });
    await Promise.resolve();
    clock.advance(30_000);
    await expect(launching).rejects.toThrow(/did not answer initialize within 30 s/);
  });

  it.each([1, 2] as const)("asks auth/status first, so an unauthenticated v%i agent sees 0 failed session/new (O1)", async (v) => {
    const f = fakeLaunch({ versions: [v], authRequired: true });
    const client = await f.launch();
    await expect(client.newSession({ cwd: "/w", mcpServers: [] })).rejects.toMatchObject({ code: -32000 });
    expect(f.stats.failedSessionNew).toBe(0);
    await client.login(client.authMethods[0].methodId);
    await expect(client.newSession({ cwd: "/w", mcpServers: [] })).resolves.toMatchObject({ sessionId: expect.any(String) });
    expect(f.stats.failedSessionNew).toBe(0);
  });
});
