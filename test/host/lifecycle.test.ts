/*
 * Agent lifecycle at the host's public boundary: sign-in and sign-out, an
 * agent that dies mid-turn, permission requests for chats nobody is looking
 * at, agent handoff, MCP settings changes, and idle shutdown. Same harness as
 * session-flow: the real extension, scripted fake agents, chat views.
 */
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
  vi.useRealTimers();
  await host?.dispose();
  host = undefined;
});

const until = (fn: () => void) => vi.waitFor(fn, { timeout: 3000, interval: 2 });
const texts = (v: FakeChatView, kind: "user" | "agent" | "notice") =>
  v.screen.transcript.filter((e) => e.kind === kind).map((e) => ("text" in e ? e.text : ""));
const tick = () => new Promise((r) => setImmediate(r));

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

/** An agent whose v1 initialize advertises sign-out and auth status. */
function withAuthCaps(a: FakeAgent, signedIn: { value: boolean }): void {
  a.on("initialize", (_p, agent) => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, auth: { logout: {}, status: {} } },
    authMethods: [{ id: "sign-in", name: "Sign in" }],
    agentInfo: { name: agent.name, version: "0.0.1" },
  }));
  a.on("auth/status", () => ({ state: signedIn.value ? "authenticated" : "unauthenticated" }));
  a.on("authenticate", () => {
    signedIn.value = true;
    return {};
  });
  a.on("logout", () => {
    signedIn.value = false;
    return {};
  });
  a.on("session/new", (_p, agent) => {
    if (!signedIn.value) throw new AgentError(-32000, "Authentication required");
    return { sessionId: `${agent.name}-s${++agent.sessionCount}` };
  });
  a.on("session/prompt", () => {
    if (!signedIn.value) throw new AgentError(-32000, "Authentication required");
    return { stopReason: "end_turn" };
  });
}

/** A prompt handler the test finishes by hand. */
function holdPrompts(a: FakeAgent): { finish: (stopReason?: string) => void; sessionId: () => string } {
  const open: { r: (v: unknown) => void; sessionId: string }[] = [];
  a.on("session/prompt", (p) => new Promise((r) => open.push({ r, sessionId: String(p.sessionId) })));
  return {
    finish: (stopReason = "end_turn") => open.shift()?.r({ stopReason }),
    sessionId: () => open[0]?.sessionId ?? "",
  };
}

const permissionRequest = (sessionId: string) => ({
  sessionId,
  toolCall: { toolCallId: "t1", title: "Run npm test", kind: "execute", status: "pending" },
  options: [
    { optionId: "yes", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ],
});

describe("sign-in and sign-out", () => {
  it("an agent that reports itself signed out at start asks for sign-in; signing in opens the session", async () => {
    const { view } = await chatWith(["A"]);
    const a = fakeAgents.current.get("A");
    const signedIn = { value: false };
    withAuthCaps(a, signedIn);

    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    expect(a.received("session/new")).toEqual([]);
    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => {
      expect(view.screen.connection.status).toBe("connected");
      expect(view.screen.session?.sessionId).toBe("A-s1");
    });
    await completeTurn(view, "A", "hello");
  });

  it("a refused sign-in says why and keeps asking; nothing reaches the agent until it succeeds", async () => {
    const { view } = await chatWith(["A"]);
    const a = fakeAgents.current.get("A");
    const signedIn = { value: false };
    withAuthCaps(a, signedIn);
    let tries = 0;
    a.on("authenticate", () => {
      if (++tries === 1) throw new AgentError(-32000, "Wrong password");
      signedIn.value = true;
      return {};
    });

    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => expect(view.screen.connection).toEqual({ status: "auth_required", detail: "Wrong password" }));
    expect(fake.messages).toContainEqual(expect.objectContaining({ level: "error", args: [expect.stringContaining("Wrong password")] }));
    const req = view.prompt("too early");
    await until(() => expect(view.screen.acks[req]?.ok).toBe(false));
    expect(a.received("session/prompt")).toEqual([]);

    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => expect(view.screen.connection.status).toBe("connected"));
    await completeTurn(view, "A", "now");
    expect(a.spawns).toBe(1);
  });

  it("signing out refuses prompts; signing in again reconnects the open chat on its session", async () => {
    const { host, view } = await chatWith(["A"]);
    const a = fakeAgents.current.get("A");
    const signedIn = { value: true };
    withAuthCaps(a, signedIn);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "before");
    const threadId = view.screen.activeThreadId;

    await host.command("shipwreck.signOut");
    expect(a.received("logout")).toHaveLength(1);
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    const req = view.prompt("while signed out");
    await until(() => expect(view.screen.acks[req]?.ok).toBe(false));
    expect(a.received("session/prompt")).toHaveLength(1);

    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => expect(view.screen.connection.status).toBe("connected"));
    expect(view.screen.activeThreadId).toBe(threadId);
    expect(view.screen.session?.sessionId).toBe("A-s1");
    await completeTurn(view, "A", "after");
    expect(a.received("session/new")).toHaveLength(1);
  });

  it("an agent that reports being signed out on its own asks for sign-in again", async () => {
    const { view } = await chatWith(["A"]);
    const a = fakeAgents.current.get("A");
    const signedIn = { value: true };
    withAuthCaps(a, signedIn);
    await connected(view, "custom:A");

    signedIn.value = false;
    a.notify("auth/status_update", { state: "unauthenticated" });
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    const req = view.prompt("expired?");
    await until(() => expect(view.screen.acks[req]?.ok).toBe(false));
    expect(a.received("session/prompt")).toEqual([]);

    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => expect(view.screen.connection.status).toBe("connected"));
    await completeTurn(view, "A", "back");
  });
});

describe("the agent dies mid-turn", () => {
  it("the turn ends with a notice, the queued prompt waits, and Restart resumes and sends it", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    a.on("session/prompt", (p, agent) => {
      agent.say(String(p.sessionId), "half an ans");
      return new Promise(() => undefined);
    });
    view.prompt("first");
    await until(() => expect(texts(view, "agent")).toEqual(["half an ans"]));
    const queued = view.prompt("second");
    await until(() => expect(view.screen.acks[queued]).toEqual({ ok: true, queued: true }));
    const threadId = view.screen.activeThreadId!;

    await a.crash(3);
    await until(() => {
      expect(view.screen.session).toBeNull();
      expect(texts(view, "notice")).toContain("The agent stopped (exit code 3).");
    });
    // The queued prompt is kept, and nothing went to the dead agent or started it again.
    await tick();
    expect(view.screen.queue).toEqual([{ text: "second", state: "queued" }]);
    expect(a.received("session/prompt")).toHaveLength(1);
    expect(a.spawns).toBe(1);

    a.on("session/prompt", () => ({ stopReason: "end_turn" }));
    view.send({ type: "command.run", command: "shipwreck.restartThread", arg: threadId });
    await until(() => {
      expect(view.screen.session).toMatchObject({ sessionId: "A-s1", busy: false });
      expect(a.received("session/prompt")).toHaveLength(2);
      expect(view.screen.queue).toEqual([]);
    });
    expect(a.spawns).toBe(2);
    expect(a.received("session/resume")).toEqual([expect.objectContaining({ sessionId: "A-s1" })]);
    expect((a.received("session/prompt")[1].prompt as { text?: string }[]).at(-1)?.text).toBe("second");
    expect(view.screen.activeThreadId).toBe(threadId);
  });

  it("a prompt sent after the crash starts the agent again on the thread's session", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "first");
    const a = fakeAgents.current.get("A");
    await a.crash();
    await until(() => expect(view.screen.session).toBeNull());

    // Sending is the user's intent to continue: the agent starts again and the thread's session resumes.
    await completeTurn(view, "A", "after crash");
    expect(a.spawns).toBe(2);
    expect(a.received("session/resume")).toEqual([expect.objectContaining({ sessionId: "A-s1" })]);
  });

  it("a pending permission card closes as cancelled when the agent dies", async () => {
    const { view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    a.on("session/prompt", (p, agent) => agent.ask("session/request_permission", permissionRequest(String(p.sessionId))).then(() => ({ stopReason: "end_turn" })));
    view.prompt("run it");
    await until(() => expect(view.screen.transcript.some((e) => e.kind === "permission" && e.state === "pending")).toBe(true));
    await a.crash();
    await until(() => expect(view.screen.transcript.find((e) => e.kind === "permission")).toMatchObject({ state: "cancelled" }));
    await until(() => expect(host!.openView("shipwreck.chat").view.badge).toBeUndefined());
  });
});

describe("permission requests nobody is looking at", () => {
  it("one for a hidden chat stays pending, counts on the badge, and can be answered once shown", async () => {
    const { host, view } = await chatWith(["A"]);
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let answer: unknown;
    a.on("session/prompt", async (p, agent) => {
      answer = await agent.ask("session/request_permission", permissionRequest(String(p.sessionId)));
      return { stopReason: "end_turn" };
    });
    view.prompt("run the tests");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    view.setVisible(false);
    await until(() => expect(view.screen.transcript.some((e) => e.kind === "permission" && e.state === "pending")).toBe(true));
    await until(() => expect(view.view.badge).toMatchObject({ value: 1 }));
    expect(answer).toBeUndefined();
    expect(a.running).toBe(true);

    view.setVisible(true);
    view.answerPermission("yes");
    await until(() => expect(view.screen.session?.busy).toBe(false));
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    await until(() => expect(view.view.badge).toBeUndefined());
    expect(host.agents.get("A").spawns).toBe(1);
  });

  it("one for a closed editor tab stays pending; reopening the thread shows it and the answer reaches the agent", async () => {
    host = await startHost({ agents: ["A"] });
    const sidebar = host.openView();
    sidebar.hello();
    const a = fakeAgents.current.get("A");
    let answer: unknown;
    a.on("session/prompt", async (p, agent) => {
      if (a.received("session/prompt").length === 1) return { stopReason: "end_turn" };
      answer = await agent.ask("session/request_permission", permissionRequest(String(p.sessionId)));
      return { stopReason: "end_turn" };
    });
    await host.command("shipwreck.newChatTab");
    const [tab] = host.panels;
    tab.hello();
    await connected(tab, "custom:A");
    await completeTurn(tab, "A", "seed");
    const threadId = tab.screen.boundThreadId!;
    tab.prompt("run the tests");
    await until(() => expect(tab.screen.session?.busy).toBe(true));
    tab.close();
    await until(() => expect(sidebar.view.badge).toMatchObject({ value: 1 }));
    await tick();
    expect(answer).toBeUndefined();
    expect(a.running).toBe(true);

    sidebar.send({ type: "openThread", threadId });
    await until(() => {
      expect(sidebar.screen.activeThreadId).toBe(threadId);
      expect(sidebar.screen.transcript.some((e) => e.kind === "permission" && e.state === "pending")).toBe(true);
    });
    sidebar.answerPermission("yes");
    await until(() => expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }));
    await until(() => expect(sidebar.view.badge).toBeUndefined());
    expect(a.spawns).toBe(1);
  });
});

describe("handing a thread to another agent", () => {
  it("is refused while the first agent is still working, and the thread stays with it", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "seed");
    const threadId = view.screen.activeThreadId;
    const hold = holdPrompts(fakeAgents.current.get("A"));
    view.prompt("long job");
    await until(() => expect(view.screen.session?.busy).toBe(true));

    // A busy thread keeps running; the view moves to a new chat on B.
    view.send({ type: "selectAgent", agentId: "custom:B" });
    await until(() => expect(view.screen.session?.agentId).toBe("custom:B"));
    expect(view.screen.activeThreadId).not.toBe(threadId);
    hold.finish();
    view.send({ type: "openThread", threadId: threadId! });
    await until(() => expect(view.screen.session).toMatchObject({ agentId: "custom:A", busy: false }));
    expect(fakeAgents.current.get("B").received("session/prompt")).toEqual([]);
  });

  it("hands over once, then continues on the new agent's session without repeating the summary", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "start");
    view.send({ type: "selectAgent", agentId: "custom:B" });
    await until(() => expect(view.screen.session?.agentId).toBe("custom:B"));
    await completeTurn(view, "B", "take over");
    await completeTurn(view, "B", "and more");
    const b = fakeAgents.current.get("B");
    const [first, second] = b.received("session/prompt").map((p) => p.prompt as { type: string; text?: string }[]);
    expect(first[0]).toMatchObject({ type: "resource_link" });
    expect(second).toEqual([{ type: "text", text: "and more" }]);
    expect(view.screen.transcript.filter((e) => e.kind === "handoff")).toHaveLength(1);
    expect(view.screen.pendingAgentId).toBeUndefined();
  });

  it("handing back to the first agent starts it on a fresh session that gets the whole thread", async () => {
    const { view } = await chatWith(["A", "B"]);
    await connected(view, "custom:A");
    await completeTurn(view, "A", "one");
    view.send({ type: "selectAgent", agentId: "custom:B" });
    await until(() => expect(view.screen.session?.agentId).toBe("custom:B"));
    fakeAgents.current.get("B").on("session/prompt", (p, agent) => {
      agent.say(String(p.sessionId), "B was here");
      return { stopReason: "end_turn" };
    });
    await completeTurn(view, "B", "two");

    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(view.screen.session).toMatchObject({ agentId: "custom:A", sessionId: "A-s2" }));
    await completeTurn(view, "A", "three");
    const a = fakeAgents.current.get("A");
    expect(a.received("session/prompt").map((p) => p.sessionId)).toEqual(["A-s1", "A-s2"]);
    const last = a.received("session/prompt")[1].prompt as { type: string; text?: string }[];
    const summary = last.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    expect(summary).toContain("one");
    expect(summary).toContain("B was here");
    expect(last.at(-1)).toEqual({ type: "text", text: "three" });
    expect(a.spawns).toBe(1);
  });
});

describe("MCP server settings", () => {
  it("a change applies to new sessions and leaves the running agent and its turn alone", async () => {
    const { view } = await chatWith(["A"], { mcpServers: { one: { command: "/opt/mcp/one" } } });
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    expect(a.received("session/new")[0].mcpServers).toEqual([expect.objectContaining({ name: "one" })]);
    const hold = holdPrompts(a);
    view.prompt("working");
    await until(() => expect(view.screen.session?.busy).toBe(true));

    fake.config.mcpServers = { two: { command: "/opt/mcp/two" } };
    host!.fireConfigChange("shipwreck.mcpServers");
    await tick();
    expect(a.spawns).toBe(1);
    expect(a.received("session/cancel")).toEqual([]);
    hold.finish();
    await until(() => expect(view.screen.session?.busy).toBe(false));

    view.send({ type: "newSession" });
    await until(() => expect(a.received("session/new")).toHaveLength(2));
    expect(a.received("session/new")[1].mcpServers).toEqual([expect.objectContaining({ name: "two" })]);
    expect(a.spawns).toBe(1);
  });
});

describe("idle shutdown", () => {
  const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

  it("stops an idle hidden agent, but never one in a turn or waiting on a permission answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { view } = await chatWith(["A"], { "agents.idleShutdownMinutes": 1 });
    await connected(view, "custom:A");
    const a = fakeAgents.current.get("A");
    let answer: unknown;
    let finish!: () => void;
    a.on("session/prompt", async (p, agent) => {
      await new Promise<void>((r) => (finish = r));
      answer = await agent.ask("session/request_permission", permissionRequest(String(p.sessionId)));
      return { stopReason: "end_turn" };
    });
    view.prompt("long job");
    await until(() => expect(view.screen.session?.busy).toBe(true));
    view.setVisible(false);

    await minutes(5);
    expect(a.running).toBe(true);
    finish();
    await until(() => expect(view.screen.transcript.some((e) => e.kind === "permission" && e.state === "pending")).toBe(true));
    await minutes(5);
    expect(a.running).toBe(true);

    view.setVisible(true);
    view.answerPermission("yes");
    await until(() => expect(view.screen.session?.busy).toBe(false));
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    view.setVisible(false);
    await minutes(3);
    await until(() => expect(a.running).toBe(false));
  });

  it("never stops an agent while its sign-in is in progress", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { view } = await chatWith(["A"], { "agents.idleShutdownMinutes": 1 });
    const a = fakeAgents.current.get("A");
    const signedIn = { value: false };
    withAuthCaps(a, signedIn);
    let approve!: () => void;
    a.on("authenticate", () => new Promise((r) => (approve = () => ((signedIn.value = true), r({}))))); // a browser sign-in
    view.send({ type: "selectAgent", agentId: "custom:A" });
    await until(() => expect(view.screen.connection.status).toBe("auth_required"));
    view.send({ type: "authenticate", methodId: "sign-in" });
    await until(() => expect(a.received("authenticate")).toHaveLength(1));

    await minutes(5);
    expect(a.running).toBe(true);
    approve();
    await until(() => expect(view.screen.connection.status).toBe("connected"));
    expect(a.spawns).toBe(1);
  });
});
