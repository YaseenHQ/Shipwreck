import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentCaps, AgentExit, ClientHandlers, Disposable, DomainEvent } from "../../src/protocol";
import { AgentPool, type PooledClient, type PoolEvent } from "../../src/acp/agentPool";
import { createAgentLauncher } from "../../src/acp/launcher";
import { ClientTerminals } from "../../src/acp/terminals/clientTerminals";
import { FakeClock } from "../helpers/fakeClock";
import { allowAll, fakeLaunch, record } from "../fakes/launchFake";

const MIN = 60_000;

/** A pooled client stand-in: the pool only needs caps, exit and shutdown. */
function stubClient(o: { resume?: boolean } = {}) {
  const exits = new Set<(e: AgentExit) => void>();
  const traffic = new Set<() => void>();
  const c = {
    caps: { resume: o.resume ?? true } as AgentCaps,
    shutdowns: 0,
    onExit: (cb: (e: AgentExit) => void): Disposable => (exits.add(cb), { dispose: () => void exits.delete(cb) }),
    onTraffic: (cb: () => void): Disposable => (traffic.add(cb), { dispose: () => void traffic.delete(cb) }),
    shutdown: () => {
      c.shutdowns++;
      return Promise.resolve();
    },
    crash: () => exits.forEach((cb) => cb({ code: 1, signal: null, requested: false })),
    frame: () => traffic.forEach((cb) => cb()),
  };
  return c;
}
type Stub = ReturnType<typeof stubClient>;

function pool(o: { visible?: boolean; minutes?: number; resume?: boolean } = {}) {
  const clock = new FakeClock();
  const clients = new Map<string, Stub>();
  const events: PoolEvent[] = [];
  const p = new AgentPool({
    clock,
    isVisible: () => o.visible ?? true,
    idleShutdownMinutes: () => o.minutes ?? 10,
    start: (id) => {
      const c = stubClient({ resume: o.resume });
      clients.set(id, c);
      return Promise.resolve(c as unknown as PooledClient);
    },
  });
  p.onEvent((e) => events.push(e));
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { p, clock, clients, events, flush, stopped: () => events.filter((e) => e.type === "stopped").map((e) => e.agentId) };
}

describe("idle shutdown (L3)", () => {
  it("arms no timer while no agent is live, then 10 min when visible and 2 min when hidden", async () => {
    const vis = pool({ visible: true });
    expect(vis.clock.pending()).toBe(0);
    await vis.p.acquire("a");
    vis.clock.advance(10 * MIN - 1000);
    await vis.flush();
    expect(vis.stopped()).toEqual([]);
    vis.clock.advance(1000);
    await vis.flush();
    expect(vis.stopped()).toEqual(["a"]);
    expect(vis.clock.pending()).toBe(0);

    const hidden = pool({ visible: false });
    await hidden.p.acquire("a");
    hidden.clock.advance(2 * MIN);
    await hidden.flush();
    expect(hidden.stopped()).toEqual(["a"]);
  });

  it("never stops a busy agent; the timer starts when the last reason is released", async () => {
    const { p, clock, flush, stopped } = pool({ visible: false });
    await p.acquire("a");
    const turn = p.retain("a", "turn");
    const ask = p.retain("a", "permission");
    clock.advance(20 * MIN);
    await flush();
    turn.dispose();
    clock.advance(5 * MIN);
    await flush();
    expect(stopped()).toEqual([]);
    ask.dispose();
    clock.advance(2 * MIN);
    await flush();
    expect(stopped()).toEqual(["a"]);
  });

  it("drops a turn retain after 30 min without wire traffic, so a stalled turn cannot pin the agent", async () => {
    const { p, clock, clients, events, flush, stopped } = pool({ visible: false });
    await p.acquire("a");
    p.retain("a", "turn");
    clock.advance(20 * MIN);
    clients.get("a")!.frame();
    clock.advance(29 * MIN);
    expect(events.some((e) => e.type === "stalled")).toBe(false);
    clock.advance(1 * MIN);
    expect(events.some((e) => e.type === "stalled")).toBe(true);
    clock.advance(2 * MIN);
    await flush();
    expect(stopped()).toEqual(["a"]);
  });

  it("keeps a visible agent that cannot reopen sessions; 0 minutes means never", async () => {
    const noResume = pool({ visible: true, resume: false });
    await noResume.p.acquire("a");
    expect(noResume.clock.pending()).toBe(0);
    const never = pool({ visible: true, minutes: 0 });
    await never.p.acquire("a");
    expect(never.clock.pending()).toBe(0);
  });
});

describe("pool limits and crashes (L2)", () => {
  it("keeps at most 2 live agents, stopping the least recently used idle one first", async () => {
    const { p, stopped } = pool();
    await p.acquire("a");
    await p.acquire("b");
    p.retain("b", "turn");
    await p.acquire("a");
    await p.acquire("c");
    expect(stopped()).toEqual(["a"]);
    expect(p.liveCount).toBe(2);
  });

  it("shares one start between concurrent acquires", async () => {
    const { p, clients } = pool();
    const [x, y] = await Promise.all([p.acquire("a"), p.acquire("a")]);
    expect(x).toBe(y);
    expect(clients.size).toBe(1);
  });

  it("reports crashes with a 0.5, 2, 8 s restart backoff and leaves restarting to the caller", async () => {
    const { p, clients, events } = pool();
    for (let i = 0; i < 4; i++) {
      await p.acquire("a");
      clients.get("a")!.crash();
    }
    expect(events.filter((e) => e.type === "crashed").map((e) => (e as { restartInMs: number }).restartInMs)).toEqual([500, 2000, 8000, 8000]);
  });

  it("stops every agent on dispose", async () => {
    const { p, clients } = pool();
    await p.acquire("a");
    await p.acquire("b");
    await p.dispose();
    expect([...clients.values()].map((c) => c.shutdowns)).toEqual([1, 1]);
    expect(p.liveCount).toBe(0);
  });
});

describe("shutdown and terminals (L2, L4)", () => {
  // The tests below spawn real processes, contained the way the extension does it.
  const exe = path.resolve("dist", `shipwreck-launch-${process.arch}.exe`);
  const launcherExe = process.platform === "win32" && fs.existsSync(exe) ? exe : null;
  const fakeAgent = path.resolve("test", "fakes", "fake-agent.mjs");

  it("shutdown ends the stream and reports a requested exit", async () => {
    const f = fakeLaunch();
    const client = await f.launch();
    const exit = new Promise<AgentExit>((r) => client.onExit(r));
    await client.shutdown({ graceMs: 50 });
    expect(await exit).toMatchObject({ requested: true });
  });

  it("contains a spawned agent: v1 callbacks, terminal kill on cancel, and no survivors after shutdown", async () => {
    const files = new Map([["/w/a.txt", "hi"]]);
    const order: string[] = [];
    const launcher = createAgentLauncher({
      clientInfo: { name: "shipwreck-test", version: "0.0.0" },
      launcherExe,
      fs: {
        readTextFile: (p) => Promise.resolve(files.get(p) ?? ""),
        writeTextFile: (p, c) => (order.push(`write ${p}`), files.set(p, c), Promise.resolve()),
      },
    });
    const h: ClientHandlers = { ...allowAll, beforeWrite: (_s, p) => (order.push(`before ${p}`), Promise.resolve()) };
    const client = await launcher.launch({ command: process.execPath, args: [fakeAgent, "--versions=1", "--ignore-eof", "--grandchild"] }, process.cwd(), h);
    expect(client.protocol).toBe(1);
    const rec = record(client);
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });

    await client.prompt(sessionId, [{ type: "text", text: "callbacks /w/a.txt" }], { idempotencyKey: "1" });
    await rec.idle(sessionId);
    const said = rec.events.filter((e): e is Extract<DomainEvent, { t: "message.chunk" }> => e.t === "message.chunk").map((e) => (e.block.type === "text" ? e.block.text : ""));
    expect(said.join("")).toBe("read:hi exit:0 out:térm");
    expect(order).toEqual(["before /w/a.txt", "write /w/a.txt"]);

    const from = rec.events.length;
    await client.prompt(sessionId, [{ type: "text", text: "spawn_and_wait" }], { idempotencyKey: "2" });
    const started = await rec.until((e) => e.t === "terminal.update" && !!e.patch.command && rec.events.indexOf(e) >= from);
    client.cancel(sessionId);
    await rec.until((e) => e.t === "terminal.update" && e.terminalId === (started as { terminalId: string }).terminalId && !!e.patch.exitStatus);

    const exit = new Promise<AgentExit>((r) => client.onExit(r));
    const t0 = Date.now();
    await client.shutdown({ graceMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1500);
    const e = await exit;
    expect(e.requested).toBe(true);
    const grandchild = Number(/grandchild (\d+)/.exec(e.stderrTail ?? "")?.[1]);
    expect(grandchild).toBeGreaterThan(0);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      // A killed process whose new parent never reaps it (PID 1 in some containers) lingers as a zombie: it is dead.
      try {
        return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
      } catch {
        return true; // no /proc (macOS): signal 0 succeeding means alive
      }
    };
    for (let i = 0; i < 20 && alive(grandchild); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(grandchild)).toBe(false);
  });

  it("stops an agent that stopped reading stdin with a large frame still queued", async () => {
    const launcher = createAgentLauncher({ clientInfo: { name: "shipwreck-test", version: "0.0.0" }, launcherExe });
    const client = await launcher.launch({ command: process.execPath, args: [fakeAgent, "--versions=1"] }, process.cwd(), allowAll);
    const a = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    const b = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    await client.prompt(a.sessionId, [{ type: "text", text: "hang" }], { idempotencyKey: "1" });
    await new Promise((r) => setTimeout(r, 300));
    // Far more than a pipe buffer: this write can never finish.
    await client.prompt(b.sessionId, [{ type: "text", text: "x".repeat(4 * 1024 * 1024) }], { idempotencyKey: "2" });

    const exit = new Promise<AgentExit>((r) => client.onExit(r));
    const t0 = Date.now();
    await client.shutdown({ graceMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1600);
    expect(await exit).toMatchObject({ requested: true });
  });

  it.each(launcherExe ? [launcherExe, null] : [null])("runs a whole command line through the shell with its quotes intact, never from the working directory (launcher %s)", async (launcher) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ship wreck-"));
    // Some hosts already set it; the terminal must not depend on that.
    const inherited = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      const script = path.join(dir, "argv.cjs");
      fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
      // cmd.exe would run this before the node on PATH.
      fs.writeFileSync(path.join(dir, "node.cmd"), "@echo hijacked\r\n");
      const terms = new ClientTerminals({ emit: () => undefined, launcher });
      const { terminalId } = terms.create({ sessionId: "s", command: `node "${script}" -m "fix bug"` }, dir);
      expect(await terms.waitForExit(terminalId)).toMatchObject({ exitCode: 0 });
      expect(JSON.parse(terms.output(terminalId).output)).toEqual(["-m", "fix bug"]);
      await terms.dispose();
    } finally {
      if (inherited !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = inherited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
