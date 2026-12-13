import { describe, expect, it } from "vitest";
import type { DomainEvent, SessionSetup } from "../../src/protocol";
import { SessionRegistry, type EngineEvent } from "../../src/engine/sessions";
import { FakeClock } from "../helpers/fakeClock";
import { FakeChanges, FakeClient, MemoryStore, byKey, deferred, harness, kindsOf, settle } from "./fakes";

const chunk = (sessionId: string, messageId: string, text: string): DomainEvent => ({
  t: "message.chunk",
  sessionId,
  kind: "agent",
  messageId,
  block: { type: "text", text },
});

function registry(store = new MemoryStore()) {
  return new SessionRegistry({ clock: new FakeClock(), store, settings: () => ({ autoApprove: "never", allowedCommands: [] }) });
}

describe("session registry", () => {
  it("routes each session's events to its own thread", async () => {
    const store = new MemoryStore();
    const reg = registry(store);
    const client = new FakeClient();
    await reg.open("A");
    await reg.open("B");
    const a = await reg.start("A", client, { agentId: "x", cwd: "/w", mcpServers: [] });
    const b = await reg.start("B", client, { agentId: "x", cwd: "/w", mcpServers: [] });
    client.emit(chunk(a.sessionId, "1", "to A"));
    client.emit(chunk(b.sessionId, "1", "to B"));
    client.emit(chunk(a.sessionId, "1", "!"));
    expect(store.entries.get("A")).toMatchObject([{ parts: [{ text: "to A!" }] }]);
    expect(store.entries.get("B")).toMatchObject([{ parts: [{ text: "to B" }] }]);
  });

  it("binds a session to the thread it was created for, whatever finishes first", async () => {
    const store = new MemoryStore();
    const reg = registry(store);
    const client = new FakeClient();
    const answers = [deferred<SessionSetup>(), deferred<SessionSetup>()];
    let call = 0;
    client.newSession = () => answers[call++].promise;
    await reg.open("A");
    await reg.open("B");
    const startA = reg.start("A", client, { agentId: "x", cwd: "/w", mcpServers: [] });
    const startB = reg.start("B", client, { agentId: "x", cwd: "/w", mcpServers: [] });
    await settle();
    answers[1].resolve({ sessionId: "sb", configOptions: [], commands: [], state: "idle" });
    answers[0].resolve({ sessionId: "sa", configOptions: [], commands: [], state: "idle" });
    await Promise.all([startA, startB]);
    expect(reg.get("A")!.slice()?.sessionId).toBe("sa");
    expect(reg.get("B")!.slice()?.sessionId).toBe("sb");
  });

  it("holds events that arrive before the session is registered", async () => {
    const store = new MemoryStore();
    const reg = registry(store);
    const client = new FakeClient();
    await reg.open("A");
    const setup = deferred<SessionSetup>();
    client.newSession = () => setup.promise;
    const started = reg.start("A", client, { agentId: "x", cwd: "/w", mcpServers: [] });
    await settle();
    client.emit({ t: "commands", sessionId: "early", commands: [{ name: "help", description: "Help" }] });
    client.emit(chunk("early", "1", "hi"));
    setup.resolve({ sessionId: "early", configOptions: [], commands: [], state: "idle" });
    await started;
    expect(reg.get("A")!.slice()?.commands).toEqual([{ name: "help", description: "Help" }]);
    expect(kindsOf(store.entries.get("A")!)).toEqual(["agent_message"]);
  });

  it("reopens a thread from storage and keeps updating its entries in place", async () => {
    const store = new MemoryStore();
    const first = registry(store);
    const client = new FakeClient();
    await first.open("A");
    const { sessionId } = await first.start("A", client, { agentId: "x", cwd: "/w", mcpServers: [] });
    client.emit({ t: "tool.upsert", sessionId, toolCallId: "t1", patch: { title: "Build", status: "in_progress" } });
    first.dispose();

    const second = registry(store);
    await second.open("A");
    const replaying = new FakeClient();
    replaying.resume = (p) => {
      replaying.emit({ t: "state", sessionId: p.sessionId, state: "running" });
      replaying.emit({ t: "tool.upsert", sessionId: p.sessionId, toolCallId: "t1", patch: { status: "completed" } });
      replaying.emit(chunk(p.sessionId, "old", "history the thread never stored"));
      return Promise.resolve({ sessionId: p.sessionId, configOptions: [], commands: [], state: "idle" });
    };
    await second.resume("A", replaying, { agentId: "x", cwd: "/w", mcpServers: [], sessionId, replay: true });
    expect(store.entries.get("A")).toMatchObject([{ key: "tool_call:t1", title: "Build", status: "completed" }]);
    // The state snapshot that preceded the answer wins over the answer's state.
    expect(second.get("A")!.slice()?.state).toBe("running");
  });

  it("registers subagents and attributes their traffic to the parent's thread", async () => {
    const t = await harness();
    t.client.emit({ t: "subagent", parentSessionId: t.sessionId, childSessionId: "kid", patch: { title: "Researcher", state: "running" } });
    t.client.emit(chunk("kid", "1", "child output"));
    t.client.emit({ t: "usage", sessionId: "kid", patch: { used: 999 } });
    expect(kindsOf(t.entries())).toEqual(["subagent", "agent_message"]);
    expect(byKey(t.entries(), "agent_message@kid:1")?.sessionId).toBe("kid");
    expect(t.slice()?.usage).toBeUndefined();
  });

  it("keeps session slices: config, commands, usage patches and title", async () => {
    const t = await harness();
    t.client.emit({ t: "usage", sessionId: t.sessionId, patch: { used: 10, size: 100 } });
    t.client.emit({ t: "usage", sessionId: t.sessionId, patch: { used: 20, cost: null } });
    t.client.emit({ t: "info", sessionId: t.sessionId, title: "Fix tests" });
    await t.reg.setConfigOption("T", "model", "fast");
    expect(t.slice()).toMatchObject({ usage: { used: 20, size: 100 }, title: "Fix tests", configOptions: [{ configId: "model", currentValue: "fast" }] });
  });

  it("streams terminal output by offset", async () => {
    const t = await harness();
    t.client.emit({ t: "terminal.chunk", sessionId: t.sessionId, terminalId: "term", text: "abc" });
    t.client.emit({ t: "terminal.chunk", sessionId: t.sessionId, terminalId: "term", text: "de" });
    t.client.emit({ t: "terminal.update", sessionId: t.sessionId, terminalId: "term", patch: { exitStatus: { exitCode: 0 } } });
    const term = t.events.filter((e): e is Extract<EngineEvent, { type: "terminal" }> => e.type === "terminal");
    expect(term.map((e) => e.append ?? e.state)).toEqual([
      { offset: 0, text: "abc" },
      { offset: 3, text: "de" },
      { exitStatus: { exitCode: 0 } },
    ]);
    expect(t.reg.get("T")!.terminalOutput("term")).toMatchObject({ offset: 0, text: "abcde" });
  });

  it("fills in a diff's blob ref and exact stats once the change tracker stored it", async () => {
    const t = await harness({ changes: new FakeChanges() });
    t.client.emit({
      t: "tool.content",
      sessionId: t.sessionId,
      toolCallId: "e",
      item: { type: "diff", changes: [{ operation: "modify", path: "/w/a" }], patch: { format: "git_patch", text: "+x" } },
    });
    await settle();
    expect(byKey(t.entries(), "tool_call:e")).toMatchObject({ content: [{ type: "diff", patchRef: { id: "blob" }, stats: { add: 7, del: 1 } }] });
  });

  it("tells the change tracker which paths the session and its subagents touched", async () => {
    const changes = new FakeChanges();
    const t = await harness({ changes });
    const s = t.sessionId;
    t.client.emit({ t: "subagent", parentSessionId: s, childSessionId: "kid", patch: {} });
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "r", patch: { locations: [{ path: "/w/a" }] } });
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "r", patch: { locations: [{ path: "/w/a" }, { path: "/w/b" }] } });
    t.client.emit({
      t: "tool.content",
      sessionId: "kid",
      toolCallId: "e",
      item: { type: "diff", changes: [{ operation: "move", path: "/w/c", oldPath: "/w/old" }] },
    });
    t.client.emit({ t: "terminal.update", sessionId: s, terminalId: "term", patch: { cwd: "/w/sub" } });
    expect(changes.touched).toEqual([`${s}: /w/a`, `${s}: /w/b`, `${s}: /w/c, /w/old`, `${s}: /w/sub`]);
  });

  it("marks paths named by read and search tools as reads, and a later edit by the same call as a write", async () => {
    const changes = new FakeChanges();
    const t = await harness({ changes });
    const s = t.sessionId;
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "r", patch: { kind: "read", locations: [{ path: "/w/a" }] } });
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "g", patch: { kind: "search" } });
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "g", patch: { locations: [{ path: "/w/b" }] } });
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "g", patch: { kind: "edit", locations: [{ path: "/w/b" }] } });
    t.client.emit({ t: "tool.upsert", sessionId: s, toolCallId: "u", patch: { locations: [{ path: "/w/c" }] } });
    expect(changes.touched).toEqual([`${s}: /w/a (read)`, `${s}: /w/b (read)`, `${s}: /w/b`, `${s}: /w/c`]);
  });

  it("cancels a tool only while it advertises cancel", async () => {
    const t = await harness();
    t.client.emit({ t: "tool.upsert", sessionId: t.sessionId, toolCallId: "t", patch: { canCancel: false } });
    expect(await t.reg.cancelTool("T", "t")).toBe(false);
    t.client.emit({ t: "tool.upsert", sessionId: t.sessionId, toolCallId: "t", patch: { canCancel: true } });
    expect(await t.reg.cancelTool("T", "t")).toBe(true);
    expect(t.client.cancelledTools).toEqual(["t"]);
  });

  it("reports an agent that exits on its own and dismisses its cards", async () => {
    const t = await harness();
    t.state("running");
    const answer = t.reg.handlers.requestPermission(
      { sessionId: t.sessionId, requestId: "r", title: "Run", options: [{ optionId: "o", name: "Allow", kind: "allow_once" }] },
      new AbortController().signal,
    );
    t.client.exit({ code: 3, stderrTail: "boom\nfatal: out of memory" });
    await expect(answer).resolves.toEqual({ outcome: "cancelled" });
    expect(t.slice()).toBeNull();
    expect(t.entries().find((e) => e.kind === "notice")).toMatchObject({
      text: "The agent stopped (exit code 3).",
      description: "fatal: out of memory",
      action: { label: "Restart", command: "shipwreck.restartThread", arg: "T" },
    });
    expect(t.reg.activity()).toEqual([expect.objectContaining({ state: "failed" })]);
  });

  it("closes the old session when a thread starts a new one", async () => {
    const t = await harness();
    await t.reg.start("T", t.client, { agentId: "a", cwd: "/w", mcpServers: [] });
    expect(t.client.closed).toEqual([t.sessionId]);
  });
});
