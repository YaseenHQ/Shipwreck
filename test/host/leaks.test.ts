/*
 * Long sessions do not pile up memory: what a closed tab, a finished chat or
 * a stopped agent held is let go. The extension runs for real against fake
 * agents; the tests reach the few internals they count through prototype
 * spies, and check behaviour at the views and on the agent wire.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connections } from "../../src/host/connections";
import { Workbench } from "../../src/host/workbench";
import { JournalThreadStore } from "../../src/threads/journalStore";
import type { AgentClient, Disposable } from "../../src/protocol";
import { HostStateStore } from "../../src/host/hostState";
import { fakeAgents, type FakeAgent } from "./fakes/fakeAgent";
import { startHost, type ExtensionHost, type FakeChatView } from "./fakes/extensionHost";

vi.mock("child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("child_process")>();
  const { fakeAgents } = await import("./fakes/fakeAgent.js");
  return { ...real, spawn: (cmd: string, args: string[]) => fakeAgents.current.spawn(cmd, args) };
});

let host: ExtensionHost | undefined;
afterEach(async () => {
  await host?.dispose();
  host = undefined;
  vi.restoreAllMocks();
});

const until = (fn: () => void) => vi.waitFor(fn, { timeout: 3000, interval: 2 });

async function connected(view: FakeChatView, agentId: string) {
  view.send({ type: "selectAgent", agentId });
  await until(() => {
    expect(view.screen.connection.status).toBe("connected");
    expect(view.screen.session?.agentId).toBe(agentId);
  });
}

async function completeTurn(view: FakeChatView, text: string) {
  const req = view.prompt(text);
  await until(() => {
    expect(view.screen.acks[req]).toEqual({ ok: true });
    expect(view.screen.session?.busy).toBe(false);
  });
}

/** The agent can close sessions, so a dropped session shows on the wire. */
function closable(a: FakeAgent): FakeAgent {
  return a.on("initialize", () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
    authMethods: [],
    agentInfo: { name: a.name, title: a.name, version: "0.0.1" },
  }));
}

/** The single instance of `cls` the extension made, caught as it calls `method`. */
function instanceOf<T extends object>(cls: { prototype: T }, method: keyof T & string): () => T {
  const spy = vi.spyOn(cls.prototype as Record<string, (...a: unknown[]) => unknown>, method);
  return () => {
    const self = spy.mock.contexts.at(-1);
    if (!self) throw new Error(`${method} was never called`);
    return self as T;
  };
}

describe("long sessions let go of what they no longer need", () => {
  it("stopping and starting an agent again and again keeps one exit listener, for the live process", async () => {
    const conns = instanceOf(Connections, "watch");
    host = await startHost({ agents: ["A"] });
    const a = fakeAgents.current.get("A");
    const view = host.openView();
    view.hello();
    await connected(view, "custom:A");
    for (let i = 0; i < 5; i++) {
      await host.command("shipwreck.stopAgents");
      await until(() => expect(a.running).toBe(false));
      await completeTurn(view, `turn ${i}`);
    }
    expect(a.spawns).toBe(6);
    expect(conns().watching).toBe(1);
    // Behaviour is unchanged: the last stop still shows the agent disconnected.
    await host.command("shipwreck.stopAgents");
    await until(() => expect(view.screen.connection.status).toBe("disconnected"));
    expect(conns().watching).toBe(0);
  });

  it("closing an empty chat tab ends its session and drops the tab's state; a tab with a conversation keeps its session", async () => {
    const wb = instanceOf(Workbench, "publishAgents");
    host = await startHost({ agents: ["A"] });
    const a = closable(fakeAgents.current.get("A"));
    const sidebar = host.openView();
    sidebar.hello();
    await connected(sidebar, "custom:A");
    const directors = wb().directorCount;

    for (let i = 0; i < 3; i++) await host.command("shipwreck.newChatTab");
    const [empty1, used, empty2] = host.panels;
    for (const p of host.panels) {
      p.hello();
      await until(() => expect(p.screen.session?.sessionId).toBeTruthy());
    }
    await completeTurn(used, "keep me");
    const ids = host.panels.map((p) => p.screen.session!.sessionId);
    expect(wb().directorCount).toBe(directors + 3);

    for (const p of [empty1, used, empty2]) p.close();
    await until(() => expect(a.received("session/close").map((p) => p.sessionId).sort()).toEqual([ids[0], ids[2]].sort()));
    expect(wb().directorCount).toBe(directors);

    // The chat with a conversation is still in the history and reopens on its live session.
    const frames = a.wire.length;
    sidebar.send({ type: "openThread", threadId: sidebar.screen.threads[0].id });
    await until(() => expect(sidebar.screen.session?.sessionId).toBe(ids[1]));
    expect(sidebar.screen.transcript.filter((e) => e.kind === "user").map((e) => e.kind === "user" && e.text)).toEqual(["keep me"]);
    // Only the sidebar's own empty draft, replaced by the reopened chat, is closed.
    expect(a.wire.slice(frames).filter((f) => f.dir === "in").map((f) => [f.method, (f.params as { sessionId?: string }).sessionId])).toEqual([
      ["session/close", "A-s1"],
    ]);
  });

  it("an empty chat tab that the sidebar still shows keeps its session when the tab closes", async () => {
    host = await startHost({ agents: ["A"] });
    const a = closable(fakeAgents.current.get("A"));
    const sidebar = host.openView();
    sidebar.hello();
    await connected(sidebar, "custom:A");
    await host.command("shipwreck.openChatInEditor");
    const tab = host.panels[0];
    tab.hello();
    await until(() => expect(tab.screen.session?.sessionId).toBe(sidebar.screen.session?.sessionId));
    tab.close();
    await completeTurn(sidebar, "still here");
    expect(a.received("session/close")).toEqual([]);
  });

  it("finished chats do not keep their journals open: only a few stay resident, and each still reads back whole", async () => {
    const store = instanceOf(JournalThreadStore, "flush");
    host = await startHost({ agents: ["A"] });
    const view = host.openView();
    view.hello();
    await connected(view, "custom:A");
    for (let i = 0; i < 9; i++) {
      if (i) view.send({ type: "newSession" });
      await until(() => expect(view.screen.session?.sessionId).toBe(`A-s${i + 1}`));
      await completeTurn(view, `chat ${i}`);
    }
    await store().flush();
    // Default residency is five threads; before, every chat that ever had a turn stayed open.
    expect(store().residentThreads().length).toBeLessThanOrEqual(5);

    const first = view.screen.threads.find((t) => t.title === "chat 0")!;
    view.send({ type: "openThread", threadId: first.id });
    await until(() => expect(view.screen.session?.sessionId).toBe("A-s1"));
    await completeTurn(view, "chat 0 again");
    await store().flush();
    const page = await store().loadTail(first.id, 50);
    const said = page.entries.flatMap((e) => (e.kind === "user_message" ? e.parts.map((p) => (p.type === "text" ? p.text : "")) : []));
    expect(said).toEqual(["chat 0", "chat 0 again"]);
  });
});

describe("Connections", () => {
  const client = () => {
    const listeners = new Set<() => void>();
    const auth = new Set<() => void>();
    const c = {
      agentInfo: { name: "a" },
      onExit: (cb: () => void): Disposable => {
        listeners.add(cb);
        return { dispose: () => void listeners.delete(cb) };
      },
      onAuthStatus: (cb: () => void): Disposable => {
        auth.add(cb);
        return { dispose: () => void auth.delete(cb) };
      },
      exit: () => [...listeners].forEach((l) => l()),
      listeners,
      auth,
    };
    return c;
  };

  it("drops each exit listener when its client exits, watches a client once, and disposes the rest", () => {
    const conns = new Connections(new HostStateStore(), () => "a");
    const one = client();
    const two = client();
    conns.set("a", { status: "connected", client: one as unknown as AgentClient });
    conns.watch("a", one as unknown as AgentClient);
    conns.watch("a", one as unknown as AgentClient);
    expect(one.listeners.size).toBe(1);
    expect(one.auth.size).toBe(1);
    one.exit();
    expect(one.listeners.size).toBe(0);
    expect(one.auth.size).toBe(0);
    expect(conns.get("a").status).toBe("disconnected");
    expect(conns.watching).toBe(0);
    conns.watch("a", two as unknown as AgentClient);
    conns.dispose();
    expect(two.listeners.size).toBe(0);
    expect(two.auth.size).toBe(0);
    expect(conns.watching).toBe(0);
  });
});
