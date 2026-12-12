/*
 * Characterization of the chat host at its public boundary: the extension
 * is activated for real, the user acts through chat views and commands, and
 * the tests look only at what the views show and at what the agent received
 * on the wire. Agents are scripted fakes behind a mocked child_process.
 *
 * Written against 0.1.2 behaviour; kept as the regression suite when the
 * host is replaced.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fake } from "../vscode-fake";
import { AgentError, fakeAgents, type FakeAgent } from "./fakes/fakeAgent";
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
});

const until = (fn: () => void) => vi.waitFor(fn, { timeout: 3000, interval: 2 });
const lastText = (v: FakeChatView, kind: "user" | "agent") => {
  const e = [...v.screen.transcript].reverse().find((x) => x.kind === kind);
  return e && "text" in e ? e.text : undefined;
};

/** The agent has sent a response whose result matches. */
const answered = (a: FakeAgent, match: (result: Record<string, unknown>) => boolean) =>
  a.wire.some((f) => f.dir === "out" && !!f.result && typeof f.result === "object" && match(f.result as Record<string, unknown>));

async function chatWith(agents: string[], config?: Record<string, unknown>) {
  host = await startHost({ agents, config });
  const view = host.openView();
  view.hello();
  return { host, view };
}

async function connected(view: FakeChatView, agentId: string) {
  view.send({ type: "selectAgent", agentId });
  await until(() => {
    expect(view.screen.connection.status).toBe("connected");
    expect(view.screen.session?.agentId).toBe(agentId);
  });
}

/** Send a prompt and wait until `agent` has answered it and the view is idle again. */
async function completeTurn(view: FakeChatView, agent: string, text: string) {
  const a = fakeAgents.current.get(agent);
  const before = a.received("session/prompt").length;
  const req = view.prompt(text);
  await until(() => {
    expect(view.screen.acks[req]).toEqual({ ok: true });
    expect(a.received("session/prompt")).toHaveLength(before + 1);
    expect(view.screen.session?.busy).toBe(false);
  });
}

describe("session flow", () => {
  it("activation registers the views and commands and starts no agent", async () => {
    host = await startHost({ agents: ["A"] });
    expect(host.commandIds()).toEqual(
      expect.arrayContaining(["shipwreck.openChat", "shipwreck.newSession", "shipwreck.cancelTurn", "shipwreck.authenticate"]),
    );
    expect(host.agents.spawned).toEqual([]);
    expect(host.fetches).toEqual([]);
  });

  it("the chat page loads the script and stylesheet the build writes", async () => {
    host = await startHost({ agents: ["A"] });
    const view = host.openView();
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- esbuild.js is the CommonJS build script
    const { configs } = require("../../esbuild.js") as { configs(o: { production: boolean }): Record<string, import("esbuild").BuildOptions> };
    const web = configs({ production: true }).webview;
    const built = (web.entryPoints as string[]).map((e) => {
      const name = path.basename(e).replace(/\.[^.]+$/, "");
      return e.endsWith(".css") ? `${name}.css` : `${name}${web.outExtension?.[".js"] ?? ".js"}`;
    });
    const html = (view.view.webview as { html: string }).html;
    const loaded = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => path.basename(m[1]));
    expect(loaded.sort()).toEqual(built.sort());
    expect(html).toMatch(/<script type="module"/);
  });

  it("selecting an agent starts it once, initializes and opens one session in the workspace", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    expect(a.spawns).toBe(1);
    expect(a.received("initialize")).toHaveLength(1);
    expect(a.received("initialize")[0]).toMatchObject({ protocolVersion: 2, clientCapabilities: expect.anything() }); // v2 offered first since 0.2.0
    const [created] = a.received("session/new");
    expect(created).toMatchObject({ cwd: fake.workspaceFolders[0].uri.fsPath, mcpServers: [] });
    expect(view.screen.session?.sessionId).toBe("A-s1");
  });

  it("an agent that cannot start shows an error and no session", async () => {
    const { host, view } = await chatWith(["Ghost"]);
    host.agents.byName.delete("Ghost"); // its command no longer exists
    view.send({ type: "selectAgent", agentId: "custom:Ghost" });
    await until(() => expect(view.screen.connection.status).toBe("error"));
    expect(view.screen.session).toBeNull();
    expect(fake.messages.some((m) => m.level === "error")).toBe(true);
  });

  it("a prompt is acknowledged, sent to the agent, and the streamed reply renders", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    a.on("session/prompt", async (p, agent) => {
      agent.say(String(p.sessionId), "Hel", "lo ", "there");
      return { stopReason: "end_turn" };
    });

    const req = view.prompt("hi agent");
    await until(() => expect(view.screen.acks[req]).toEqual({ ok: true }));
    await until(() => {
      expect(lastText(view, "agent")).toBe("Hello there");
      expect(view.screen.session?.busy).toBe(false);
    });
    expect(lastText(view, "user")).toBe("hi agent");
    const [sent] = a.received("session/prompt");
    expect(sent).toMatchObject({ sessionId: "A-s1", prompt: [{ type: "text", text: "hi agent" }] });
    // The first prompt makes a thread named after it.
    expect(view.screen.threads.map((t) => t.title)).toEqual(["hi agent"]);
    expect(view.screen.activeThreadId).toBe(view.screen.threads[0].id);
  });

  // Changed in 0.2.0: 0.1.2 rejected a prompt sent while a turn ran; now it waits in the queue and goes next.
  it("a second prompt while a turn runs is queued and sent when the turn ends", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const finishers: (() => void)[] = [];
    fakeAgents.current.get("A").on("session/prompt", () => new Promise((r) => finishers.push(() => r({ stopReason: "end_turn" }))));

    const first = view.prompt("one");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    const second = view.prompt("two");
    await until(() => expect(view.screen.acks[second]).toEqual({ ok: true, queued: true }));
    expect(view.screen.acks[first]).toEqual({ ok: true });
    expect(fakeAgents.current.get("A").received("session/prompt")).toHaveLength(1);
    finishers[0]();
    await until(() => expect(fakeAgents.current.get("A").received("session/prompt")).toHaveLength(2));
    finishers[1]();
    await until(() => expect(view.screen.session?.busy).toBe(false));
    expect(view.screen.transcript.filter((e) => e.kind === "user").map((e) => e.kind === "user" && e.text)).toEqual(["one", "two"]);
  });

  it("cancel sends session/cancel and the turn ends when the agent answers cancelled", async () => {
    const { host, view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let finish!: (r: unknown) => void;
    a.on("session/prompt", () => new Promise((r) => (finish = r)));
    a.on("session/cancel", () => finish({ stopReason: "cancelled" }));

    view.prompt("long job");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    view.send({ type: "cancel" });
    await until(() => expect(view.screen.session?.busy).toBe(false));
    expect(a.received("session/cancel")).toEqual([{ sessionId: "A-s1" }]);

    // The command path does the same.
    view.prompt("again");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    await host.command("shipwreck.cancelTurn");
    await until(() => expect(view.screen.session?.busy).toBe(false));
    expect(a.received("session/cancel")).toHaveLength(2);
  });

  it("with switchWhileRunning \"ask\", leaving a working chat asks first: dismiss stays, Stop it cancels and moves on", async () => {
    const { view } = await chatWith(["A"], { switchWhileRunning: "ask" });
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let finish!: (r: unknown) => void;
    a.on("session/prompt", () => new Promise((r) => (finish = r)));
    a.on("session/cancel", () => finish({ stopReason: "cancelled" }));
    view.prompt("long job");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    const working = view.screen.boundThreadId;

    fake.messageAnswer = undefined;
    view.send({ type: "newSession" });
    await until(() => expect(fake.messages.some((m) => String(m.args[0]).includes("still working"))).toBe(true));
    expect(view.screen.boundThreadId).toBe(working);
    expect(a.received("session/cancel")).toEqual([]);

    fake.messageAnswer = "Stop it";
    view.send({ type: "newSession" });
    await until(() => expect(view.screen.boundThreadId).not.toBe(working));
    expect(a.received("session/cancel")).toHaveLength(1);
  });

  it("a permission request shows a card, and the picked option goes back to the agent", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let answer: unknown;
    a.on("session/prompt", async (p, agent) => {
      answer = await agent.ask("session/request_permission", {
        sessionId: p.sessionId,
        toolCall: { toolCallId: "t1", title: "Run npm test", kind: "execute", status: "pending" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      });
      return { stopReason: "end_turn" };
    });

    view.prompt("run the tests");
    await until(() =>
      expect(view.screen.transcript).toContainEqual(
        expect.objectContaining({ kind: "permission", title: "Run npm test", state: "pending" }),
      ),
    );
    view.answerPermission("yes");
    await until(() => expect(view.screen.session?.busy).toBe(false));
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(view.screen.transcript).toContainEqual(
      expect.objectContaining({ kind: "permission", state: "selected", selected: "yes" }),
    );
  });

  it("cancelling a turn answers its pending permission as cancelled", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let answer: unknown;
    a.on("session/prompt", async (p, agent) => {
      answer = await agent.ask("session/request_permission", {
        sessionId: p.sessionId,
        toolCall: { toolCallId: "t1", title: "Delete build/" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      });
      return { stopReason: "cancelled" };
    });

    view.prompt("clean up");
    await until(() => expect(view.screen.transcript.some((e) => e.kind === "permission")).toBe(true));
    view.send({ type: "cancel" });
    await until(() => expect(answer).toEqual({ outcome: { outcome: "cancelled" } }));
    await until(() => expect(view.screen.session?.busy).toBe(false));
  });

  it("re-selecting while the first agent's session is still opening: the newest pick wins", async () => {
    const { view } = await chatWith(["A", "B"]);
    const a = fakeAgents.current.get("A");
    let release!: () => void;
    a.on("session/new", (_p, agent) => new Promise((r) => (release = () => r({ sessionId: `${agent.name}-s${++agent.sessionCount}` }))));
    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(a.received("session/new")).toHaveLength(1));
    await connected(view, "custom:B");

    // A's late answer changes nothing: B stays selected and gets the next prompt.
    release();
    await until(() => expect(answered(a, (r) => r.sessionId === "A-s1")).toBe(true));
    await completeTurn(view, "B", "hello B");
    expect(view.screen.activeAgentId).toBe("custom:B");
    expect(view.screen.session).toMatchObject({ agentId: "custom:B", sessionId: "B-s1" });
    expect(view.screen.connection.status).toBe("connected");
    expect(a.received("session/prompt")).toEqual([]);
  });

  it("a prompt sent while the agent's session is still opening is accepted on that one session", async () => {
    const { view } = await chatWith(["A"]);
    const a = fakeAgents.current.get("A");
    let release!: () => void;
    a.on("session/new", (_p, agent) => new Promise((r) => (release = () => r({ sessionId: `${agent.name}-s${++agent.sessionCount}` }))));
    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(a.received("session/new")).toHaveLength(1));
    const req = view.prompt("first message");
    release();
    await until(() => {
      expect(view.screen.acks[req]).toEqual({ ok: true });
      expect(view.screen.session?.busy).toBe(false);
    });
    expect(a.received("session/new")).toHaveLength(1);
    expect(a.received("session/prompt")).toEqual([expect.objectContaining({ sessionId: "A-s1" })]);
  });

  it("switching agents while a turn runs leaves it running in its own thread and frees the composer", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let finish!: () => void;
    a.on("session/prompt", (p, agent) => {
      return new Promise((r) => {
        finish = () => {
          agent.say(String(p.sessionId), "A finished");
          r({ stopReason: "end_turn" });
        };
      });
    });
    view.prompt("slow job");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    const running = view.screen.activeThreadId!;

    view.send({ type: "selectAgent", agentId: "custom:B" });
    await until(() => {
      expect(view.screen.session?.agentId).toBe("custom:B");
      expect(view.screen.connection.status).toBe("connected");
    });
    expect(view.screen.activeThreadId).toBeUndefined();
    expect(view.screen.session?.busy).toBe(false);
    expect(view.screen.transcript).toEqual([]);
    expect(a.running).toBe(true);
    expect(a.received("session/cancel")).toEqual([]);

    // The turn finishes off screen; its reply lands in its own thread only.
    finish();
    await until(() => expect(answered(a, (r) => r.stopReason === "end_turn")).toBe(true));
    await completeTurn(view, "B", "meanwhile");
    expect(view.screen.transcript.some((e) => e.kind === "agent" && e.text === "A finished")).toBe(false);
    view.send({ type: "openThread", threadId: running });
    await until(() => {
      expect(view.screen.activeThreadId).toBe(running);
      expect(lastText(view, "agent")).toBe("A finished");
    });
  });

  it("a failed sign-in keeps the thread and refuses prompts; a retry connects and the prompt goes through", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "seed");
    const threadId = view.screen.activeThreadId;
    const b = fakeAgents.current.get("B");
    let signIns = 0;
    b.on("session/new", (_p, agent) => {
      if (signIns < 2) throw new AgentError(-32000, "Authentication required");
      return { sessionId: `${agent.name}-s${++agent.sessionCount}` };
    });
    b.on("authenticate", () => {
      if (++signIns < 2) throw new AgentError(-32000, "Sign-in refused");
      return {};
    });

    view.send({ type: "selectAgent", agentId: "custom:B" });
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    const before = view.screen.transcript.length;
    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => expect(b.received("authenticate")).toHaveLength(1));
    const draft = view.prompt("draft while signed out");
    await until(() => expect(view.screen.acks[draft]?.ok).toBe(false));
    expect(view.screen.connection.status).toBe("auth_required");
    expect(view.screen.activeThreadId).toBe(threadId);
    expect(view.screen.transcript).toHaveLength(before);
    expect(b.received("session/prompt")).toEqual([]);

    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => {
      expect(view.screen.connection.status).toBe("connected");
      expect(view.screen.session?.agentId).toBe("custom:B");
    });
    expect(view.screen.activeThreadId).toBe(threadId);
    await completeTurn(view, "B", "draft while signed out");
    expect((b.received("session/prompt")[0].prompt as { text?: string }[]).at(-1)?.text).toBe("draft while signed out");
    expect(b.spawns).toBe(1);
  });

  it("an agent that exited is started again when its thread is reopened, and resumes the thread's session", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "alpha");
    const alpha = view.screen.activeThreadId!;
    view.send({ type: "newSession" });
    await until(() => expect(view.screen.session?.sessionId).toBe("A-s2"));
    await connected(view, "custom:B");

    const a = fakeAgents.current.get("A");
    await a.crash();
    view.send({ type: "openThread", threadId: alpha });
    await until(() => {
      expect(view.screen.activeThreadId).toBe(alpha);
      expect(view.screen.session).toMatchObject({ agentId: "custom:A", sessionId: "A-s1" });
      expect(view.screen.connection.status).toBe("connected");
    });
    expect(a.spawns).toBe(2);
    expect(a.received("session/resume")).toEqual([expect.objectContaining({ sessionId: "A-s1" })]);
    expect(view.screen.transcript.filter((e) => e.kind === "user").map((e) => e.kind === "user" && e.text)).toEqual(["alpha"]);
    await completeTurn(view, "A", "still here");
  });

  it("the crash notice's Restart button starts the agent again and resumes the open chat", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "alpha");
    const alpha = view.screen.activeThreadId!;

    const a = fakeAgents.current.get("A");
    await a.crash();
    await until(() => expect(view.screen.session).toBeNull());
    view.send({ type: "command.run", command: "shipwreck.restartThread", arg: alpha });
    await until(() => {
      expect(view.screen.session).toMatchObject({ agentId: "custom:A", sessionId: "A-s1" });
      expect(view.screen.connection.status).toBe("connected");
    });
    expect(a.spawns).toBe(2);
    expect(a.received("session/resume")).toEqual([expect.objectContaining({ sessionId: "A-s1" })]);
    expect(view.screen.activeThreadId).toBe(alpha);
    await completeTurn(view, "A", "still here");
  });

  it("an agent that requires sign-in shows auth_required, and signing in opens the session", async () => {
    host = await startHost({ agents: ["A"] });
    const a = fakeAgents.current.get("A");
    let signedIn = false;
    a.on("session/new", (_p, agent) => {
      if (!signedIn) throw new AgentError(-32000, "Authentication required");
      return { sessionId: `${agent.name}-s${++agent.sessionCount}` };
    });
    a.on("authenticate", () => {
      signedIn = true;
      return {};
    });
    const view = host.openView();
    view.hello();
    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    expect(view.screen.authMethods).toEqual([{ id: "sign-in", name: "Sign in" }]);
    expect(view.screen.session).toBeNull();

    // A prompt before signing in is refused without reaching the agent.
    const req = view.prompt("hello?");
    await until(() => expect(view.screen.acks[req]?.ok).toBe(false));
    expect(a.received("session/prompt")).toEqual([]);

    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => {
      expect(view.screen.connection.status).toBe("connected");
      expect(view.screen.session?.agentId).toBe("custom:A");
    });
    expect(a.received("authenticate")).toEqual([{ methodId: "sign-in" }]);
    expect(a.spawns).toBe(1);
  });

  it("switching agents mid-thread keeps the thread and hands its context to the new agent", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    fakeAgents.current.get("A").on("session/prompt", async (p, agent) => {
      agent.say(String(p.sessionId), "A did the first part");
      return { stopReason: "end_turn" };
    });
    await completeTurn(view, "A", "start the work");
    expect(lastText(view, "agent")).toBe("A did the first part");
    const threadId = view.screen.activeThreadId;

    view.send({ type: "selectAgent", agentId: "custom:B" });
    await until(() => {
      expect(view.screen.session?.agentId).toBe("custom:B");
      expect(view.screen.connection.status).toBe("connected");
    });
    expect(view.screen.activeThreadId).toBe(threadId);
    expect(view.screen.pendingAgentId).toBe("custom:B");
    expect(view.screen.transcript.map((e) => e.kind)).toEqual(["user", "agent"]);

    const b = fakeAgents.current.get("B");
    view.prompt("finish it");
    await until(() => expect(b.received("session/prompt")).toHaveLength(1));
    const blocks = b.received("session/prompt")[0].prompt as { type: string; text?: string; name?: string }[];
    // The handoff leads with a link to the full transcript and a summary of what B has not seen.
    expect(blocks[0]).toMatchObject({ type: "resource_link", name: "Thread transcript" });
    expect(blocks[1].type).toBe("text");
    expect(blocks[1].text).toContain("A did the first part");
    expect(blocks.at(-1)).toEqual({ type: "text", text: "finish it" });
    await until(() =>
      expect(view.screen.transcript).toContainEqual(expect.objectContaining({ kind: "handoff", toAgentId: "custom:B" })),
    );
    // A keeps running in the pool; nothing was restarted.
    expect(fakeAgents.current.get("A").spawns).toBe(1);
    expect(b.spawns).toBe(1);
    expect(view.screen.threads.find((t) => t.id === threadId)?.agents).toEqual(["custom:A", "custom:B"]);
  });

  it("new chat leaves the thread list intact and starts an empty transcript on a fresh session", async () => {
    const { host, view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "first thread");

    await host.command("shipwreck.newSession");
    await until(() => expect(view.screen.session?.sessionId).toBe("A-s2"));
    expect(view.screen.transcript).toEqual([]);
    expect(view.screen.activeThreadId).toBeUndefined();
    expect(view.screen.threads.map((t) => t.title)).toEqual(["first thread"]);
  });

  it("threads can be reopened, renamed and deleted", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "alpha");
    const alpha = view.screen.threads[0].id;
    view.send({ type: "newSession" });
    await until(() => expect(view.screen.session?.sessionId).toBe("A-s2"));
    await completeTurn(view, "A", "beta");
    expect(view.screen.threads).toHaveLength(2);

    // The agent still holds the thread's session, so reopening costs no agent call.
    const a = fakeAgents.current.get("A");
    const frames = a.wire.length;
    view.send({ type: "openThread", threadId: alpha });
    await until(() => {
      expect(view.screen.activeThreadId).toBe(alpha);
      expect(view.screen.session?.sessionId).toBe("A-s1");
    });
    expect(view.screen.transcript.filter((e) => e.kind === "user").map((e) => e.kind === "user" && e.text)).toEqual(["alpha"]);
    expect(a.wire.slice(frames)).toEqual([]);

    view.send({ type: "renameThread", threadId: alpha, title: "  Alpha work  " });
    await until(() => expect(view.screen.threads.find((t) => t.id === alpha)?.title).toBe("Alpha work"));

    fake.messageAnswer = "Delete";
    view.send({ type: "deleteThread", threadId: alpha });
    await until(() => expect(view.screen.threads.map((t) => t.title)).toEqual(["beta"]));
    expect(view.screen.activeThreadId).toBeUndefined();
    expect(view.screen.transcript).toEqual([]);
  });

  it("threads survive a restart of the extension", async () => {
    const first = await startHost({ agents: ["A"] });
    host = first;
    const view = first.openView();
    view.hello();
    await connected(view, "custom:A");
    await completeTurn(view, "A", "remember me");
    const { storageDir, globalState } = first;
    // Dispose flushes; a second activation over the same storage reads it back.
    host = undefined;
    await first.dispose({ keepStorage: true });
    host = await startHost({ agents: ["A"], storageDir, globalState });
    const again = host.openView();
    again.hello();
    await until(() => expect(again.screen.threads.map((t) => t.title)).toEqual(["remember me"]));
    expect(host.agents.spawned).toEqual([]);

    // Opening it starts the agent and resumes the thread's session; the stored transcript is shown.
    again.send({ type: "openThread", threadId: again.screen.threads[0].id });
    await until(() => expect(again.screen.session?.sessionId).toBe("A-s1"));
    const a = fakeAgents.current.get("A");
    expect(a.received("session/resume")).toEqual([expect.objectContaining({ sessionId: "A-s1" })]);
    expect(a.received("session/new")).toEqual([]);
    expect(again.screen.transcript.map((e) => e.kind)).toEqual(["user"]);
  });

  it("two chats in editor tabs run turns on their own sessions at the same time", async () => {
    host = await startHost({ agents: ["A"] });
    const a = fakeAgents.current.get("A");
    const finishers: (() => void)[] = [];
    a.on("session/prompt", () => new Promise((r) => finishers.push(() => r({ stopReason: "end_turn" }))));
    await host.command("shipwreck.newChatTab");
    await host.command("shipwreck.newChatTab");
    const [one, two] = host.panels;
    for (const p of [one, two]) {
      p.hello();
      await connected(p, "custom:A");
    }
    one.prompt("first tab");
    two.prompt("second tab");
    await until(() => expect(a.received("session/prompt")).toHaveLength(2));
    expect(new Set(a.received("session/prompt").map((p) => p.sessionId)).size).toBe(2);
    expect(one.screen.session?.busy && two.screen.session?.busy).toBe(true);
    for (const f of finishers) f();
    await until(() => expect(one.screen.session?.busy || two.screen.session?.busy).toBe(false));
    expect(lastText(one, "user")).toBe("first tab");
    expect(lastText(two, "user")).toBe("second tab");
    expect(a.spawns).toBe(1);
  });

  it("closing the window stops every agent, even one in the middle of a turn", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    a.on("session/prompt", () => new Promise(() => undefined));
    view.prompt("never ends");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    const started = Date.now();
    await host!.dispose();
    host = undefined;
    expect(a.running).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("shipwreck.defaultAgent picks the agent by name until the user picks one", async () => {
    host = await startHost({ agents: ["A", "B"], config: { defaultAgent: "B" } });
    const view = host.openView();
    view.hello();
    await until(() => expect(view.screen.activeAgentId).toBe("custom:B"));
    expect(host.agents.spawned).toEqual([]);
  });

  it("the remembered agent starts on the first send, not when the view opens", async () => {
    const first = await startHost({ agents: ["A"] });
    host = first;
    const v1 = first.openView();
    v1.hello();
    await connected(v1, "custom:A");
    const { storageDir, globalState } = first;
    host = undefined;
    await first.dispose({ keepStorage: true });

    host = await startHost({ agents: ["A"], storageDir, globalState });
    const view = host.openView();
    view.hello();
    await until(() => expect(view.screen.activeAgentId).toBe("custom:A"));
    expect(host.agents.spawned).toEqual([]);

    const req = view.prompt("hello again");
    await until(() => expect(view.screen.acks[req]).toEqual({ ok: true }));
    const a = fakeAgents.current.get("A");
    expect(a.received("session/new")).toHaveLength(1);
    expect(a.received("session/prompt")).toHaveLength(1);
  });

  it("focusing the composer starts the picked agent ahead of the first send, without a session", async () => {
    const first = await startHost({ agents: ["A"] });
    host = first;
    const v1 = first.openView();
    v1.hello();
    await connected(v1, "custom:A");
    const { storageDir, globalState } = first;
    host = undefined;
    await first.dispose({ keepStorage: true });

    host = await startHost({ agents: ["A"], storageDir, globalState, config: { prewarm: true } });
    const view = host.openView();
    view.hello();
    view.send({ type: "intent" });
    const a = fakeAgents.current.get("A");
    await until(() => expect(a.received("initialize").length).toBeGreaterThan(0));
    expect(a.running).toBe(true);
    expect(a.received("session/new")).toEqual([]);
  });
});
