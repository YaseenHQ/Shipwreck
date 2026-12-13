/*
 * Deactivation: VS Code ends the extension host once `deactivate` settles or
 * the host's deadline passes, and nothing kills an agent's process group
 * after that. Found by the real-VS-Code run (test/e2e): with the agent grace
 * as long as the deadline, an agent that ignored EOF died with the host but
 * its own child process lived on.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentCaps, Disposable } from "../../src/protocol";
import { AgentPool, type PooledClient } from "../../src/acp/agentPool";
import { createAgentLauncher } from "../../src/acp/launcher";
import { SHUTDOWN_AGENT_GRACE_MS, SHUTDOWN_DEADLINE_MS } from "../../src/host/shutdown";
import { allowAll } from "../fakes/launchFake";

const root = path.resolve(__dirname, "../..");
const fakeAgent = path.join(root, "test", "fakes", "fake-agent.mjs");
const watchdog = path.join(root, "native", "watchdog", "agentWatchdog.cjs");

/** Live (non-zombie) processes whose arguments include `tag`. */
function tagged(tag: string): number[] {
  const out: number[] = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(tag)) continue;
      if (/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"))) continue;
      out.push(Number(pid));
    } catch {
      /* exited meanwhile */
    }
  }
  return out;
}

describe("agent shutdown at deactivation", () => {
  it("dispose passes its grace to every agent's shutdown", async () => {
    const graces: (number | undefined)[] = [];
    const pool = new AgentPool({
      start: () =>
        Promise.resolve({
          caps: {} as AgentCaps,
          onExit: (): Disposable => ({ dispose: () => undefined }),
          onTraffic: (): Disposable => ({ dispose: () => undefined }),
          shutdown: (o?: { graceMs?: number }) => (graces.push(o?.graceMs), Promise.resolve()),
        } as unknown as PooledClient),
      graceMs: 5000,
    });
    await pool.acquire("a");
    await pool.acquire("b");
    await pool.dispose({ graceMs: 123 });
    expect(graces).toEqual([123, 123]);
  });

  it("the grace leaves room inside the deadline for the kill", () => {
    expect(SHUTDOWN_AGENT_GRACE_MS).toBeLessThanOrEqual(SHUTDOWN_DEADLINE_MS - 500);
  });

  it.runIf(process.platform === "linux")("an agent that ignores EOF is gone with its child process before the deadline", async () => {
    const tag = `--shutdown-test=${process.pid}-${Date.now()}`;
    const launcher = createAgentLauncher({ clientInfo: { name: "shipwreck-test", version: "0.0.0" }, launcherExe: null, watchdog });
    const pool = new AgentPool({
      start: async () =>
        (await launcher.launch({ command: process.execPath, args: [fakeAgent, "--versions=1", "--ignore-eof", "--grandchild", tag] }, process.cwd(), allowAll)) as PooledClient,
    });
    await pool.acquire("fake");
    await expect.poll(() => tagged(tag).length, { timeout: 5000 }).toBe(2);

    const disposed = pool.dispose({ graceMs: SHUTDOWN_AGENT_GRACE_MS });
    // VS Code may end the host at the deadline; after that nothing kills the group. Check with a margin.
    await new Promise((r) => setTimeout(r, SHUTDOWN_DEADLINE_MS - 200));
    const left = tagged(tag);
    await disposed;
    expect(left).toEqual([]);
  });
});
