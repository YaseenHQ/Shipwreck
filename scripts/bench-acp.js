/*
 * Bench section "acpLaunch": ACP launch cost against the fake agent
 * (test/fakes/fake-agent.mjs over stdio), through the shipping launcher,
 * negotiation and SDK clients. Required by scripts/bench.js.
 *
 * - probeV2: no profile, a v1+v2 agent (target: 1 spawn, at most 2 initializes)
 * - cachedV2: profile says v2 (1 spawn, 1 initialize)
 * - cachedV1: profile says v1, a v1-only agent (1 spawn, exactly 1 initialize)
 * - inMemoryTurn: one v2 prompt to idle on the in-memory fake (target <= 30 ms)
 */
"use strict";
const fs = require("fs");
const path = require("path");

const RUNS = 5;

async function benchAcpLaunch({ bundle, root, median, round }) {
  const load = bundle(
    "acp-launch",
    `export { createAgentLauncher, spawnTransport } from "./src/acp/launcher";
     export { fakeLaunch, MemoryProfiles, record } from "./test/fakes/launchFake";`,
  );
  const { createAgentLauncher, spawnTransport, fakeLaunch, MemoryProfiles, record } = load();
  const fake = path.join(root, "test", "fakes", "fake-agent.mjs");
  const exe = path.join(root, "dist", `shipwreck-launch-${process.arch}.exe`);
  const launcherExe = process.platform === "win32" && fs.existsSync(exe) ? exe : null;
  const handlers = {
    requestPermission: (r) => Promise.resolve({ outcome: "selected", optionId: r.options[0].optionId }),
    elicit: () => Promise.resolve({ action: "cancel" }),
  };

  async function scenario(versions, cached) {
    const ms = [];
    let spawns = 0;
    let initializes = 0;
    let protocol;
    for (let i = 0; i < RUNS; i++) {
      const profiles = new MemoryProfiles();
      if (cached) await profiles.set("fake@1", { protocol: cached, caps: {}, authMethods: [], checkedAt: 0 });
      let runSpawns = 0;
      let runInits = 0;
      const launcher = createAgentLauncher({
        clientInfo: { name: "shipwreck-bench", version: "0" },
        profiles,
        launcherExe,
        transport: (spec, cwd) => (runSpawns++, spawnTransport(spec, cwd, { launcherExe })),
        onFrame: (dir, m) => {
          if (dir === "out" && m.method === "initialize") runInits++;
        },
      });
      const t = performance.now();
      const client = await launcher.launch(
        { command: process.execPath, args: [fake, `--versions=${versions}`], agentId: "fake", version: "1" },
        root,
        handlers,
      );
      ms.push(performance.now() - t);
      protocol = client.protocol;
      spawns = Math.max(spawns, runSpawns);
      initializes = Math.max(initializes, runInits);
      await client.shutdown({ graceMs: 1500 });
    }
    return { protocol, spawns, initializes, launchMedianMs: round(median(ms)) };
  }

  async function inMemoryTurn() {
    const f = fakeLaunch();
    const client = await f.launch();
    const rec = record(client);
    const { sessionId } = await client.newSession({ cwd: "/w", mcpServers: [] });
    const ms = [];
    for (let i = 0; i < 20; i++) {
      const from = rec.events.length;
      const t = performance.now();
      await client.prompt(sessionId, [{ type: "text", text: `echo ${i}` }], { idempotencyKey: `k${i}` });
      await rec.idle(sessionId, from);
      ms.push(performance.now() - t);
    }
    await client.shutdown({ graceMs: 10 });
    return { turns: ms.length, medianMs: round(median(ms)), maxMs: round(Math.max(...ms)) };
  }

  // Warm-up: the first spawn bundles the fake into node_modules/.cache.
  await scenario("1,2", 2).catch(() => undefined);
  return {
    agent: "test/fakes/fake-agent.mjs (node, stdio)",
    containment: launcherExe ? "job launcher" : process.platform === "win32" ? "taskkill fallback" : "process group",
    probeV2: await scenario("1,2", undefined),
    cachedV2: await scenario("1,2", 2),
    cachedV1: await scenario("1", 1),
    inMemoryTurn: await inMemoryTurn(),
  };
}

module.exports = { benchAcpLaunch };
