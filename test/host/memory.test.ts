/*
 * Heap growth of the extension host over a long session, for `npm run bench`
 * (section `longSessionHeap`). Skipped in the test run: the bench starts it
 * with SHIPWRECK_MEM_BENCH set to the file the numbers go to.
 *
 * Each workload runs three rounds; round 0 warms up (code, caches), and the
 * numbers are the heap growth of rounds 1 and 2, after a full GC. What the
 * test harness itself keeps (the fake agent's wire log, the views' message
 * log, the closed tabs) is cleared before each reading, so the growth is the
 * extension's.
 */
import * as fs from "node:fs";
import * as v8 from "node:v8";
import * as vm from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { fakeAgents } from "./fakes/fakeAgent";
import { startHost, type ExtensionHost, type FakeChatView } from "./fakes/extensionHost";

vi.mock("child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("child_process")>();
  const { fakeAgents } = await import("./fakes/fakeAgent.js");
  return { ...real, spawn: (cmd: string, args: string[]) => fakeAgents.current.spawn(cmd, args) };
});

const out = process.env.SHIPWRECK_MEM_BENCH;
const until = (fn: () => void) => vi.waitFor(fn, { timeout: 5000, interval: 2 });
const text = "x".repeat(2000);

let host: ExtensionHost | undefined;
afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

async function turn(view: FakeChatView, prompt: string) {
  const req = view.prompt(prompt);
  await until(() => {
    expect(view.screen.acks[req]).toEqual({ ok: true });
    expect(view.screen.session?.busy).toBe(false);
  });
}

it.runIf(!!out)("long session heap", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  host = await startHost({ agents: ["A"] });
  const h = host;
  const a = fakeAgents.current.get("A");
  a.on("session/prompt", (p) => {
    a.say(p.sessionId as string, text, text, text);
    return { stopReason: "end_turn" };
  });
  const view = h.openView();
  view.hello();
  view.send({ type: "selectAgent", agentId: "custom:A" });
  await until(() => expect(view.screen.connection.status).toBe("connected"));
  await turn(view, "warm up");

  const heapMiB = async () => {
    a.wire.length = 0;
    view.posted.length = 0;
    h.panels.length = 0;
    for (let i = 0; i < 4; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 5));
    }
    return process.memoryUsage().heapUsed / 1024 / 1024;
  };
  const growth = async (round: () => Promise<void>) => {
    await round();
    const start = await heapMiB();
    const mib: number[] = [];
    for (let r = 0; r < 2; r++) {
      await round();
      mib.push(Math.round(((await heapMiB()) - start) * 100) / 100);
    }
    return mib;
  };

  const result = {
    // 20 chats of 10 turns (each reply ~6 KB), new chat between them.
    chats20x10TurnsMiB: await growth(async () => {
      for (let c = 0; c < 20; c++) {
        view.send({ type: "newSession" });
        await until(() => expect(view.screen.session?.busy).toBe(false));
        for (let t = 0; t < 10; t++) await turn(view, `chat ${c} turn ${t} ${text}`);
      }
    }),
    // 50 new-chat editor tabs opened and closed.
    tabs50OpenCloseMiB: await growth(async () => {
      for (let i = 0; i < 50; i++) {
        await h.command("shipwreck.newChatTab");
        const p = h.panels[h.panels.length - 1];
        p.hello();
        await until(() => expect(p.screen.session).toBeTruthy());
        p.close();
      }
    }),
    // The agent stopped and started again 50 times, one turn each.
    agentRestarts50MiB: await growth(async () => {
      for (let i = 0; i < 50; i++) {
        await h.command("shipwreck.stopAgents");
        await until(() => expect(a.running).toBe(false));
        await turn(view, `restart ${i}`);
      }
    }),
  };
  fs.writeFileSync(out!, JSON.stringify(result));
}, 600_000);
