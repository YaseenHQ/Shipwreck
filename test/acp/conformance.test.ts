/**
 * Client-side conformance, one test per row of the ACP v2 checklist
 * (C1–C32) that the wire layer owns, plus the 8.4 follow-ups. Each runs a
 * real negotiation and the SDK clients against the in-memory fake.
 */
import { describe, expect, it } from "vitest";
import type { AgentClient, ClientHandlers, DomainEvent, McpServerSpec, PermissionAsk } from "../../src/protocol";
import type { FakeOptions } from "../fakes/fakeAgent";
import { allowAll, fakeLaunch, record } from "../fakes/launchFake";

type Ev<T extends DomainEvent["t"]> = Extract<DomainEvent, { t: T }>;
const of = <T extends DomainEvent["t"]>(events: DomainEvent[], t: T, sessionId?: string) =>
  events.filter((e): e is Ev<T> => e.t === t && (sessionId === undefined || ("sessionId" in e && e.sessionId === sessionId)));

async function session(o: FakeOptions = {}, h: ClientHandlers = allowAll) {
  const f = fakeLaunch(o);
  const client = await f.launch(h);
  const rec = record(client);
  const setup = await client.newSession({ cwd: "/w", mcpServers: [] });
  return { f, client, rec, setup, sessionId: setup.sessionId };
}

/** Send a prompt and wait for the turn's idle state. */
async function turn(client: AgentClient, rec: ReturnType<typeof record>, sessionId: string, text: string) {
  const from = rec.events.length;
  await client.prompt(sessionId, [{ type: "text", text }], { idempotencyKey: crypto.randomUUID() });
  const idle = await rec.idle(sessionId, from);
  return { idle, events: rec.events.slice(from) };
}

describe("ACP v2 conformance (wire layer)", () => {
  it("C1/C2/C3: speaks v2 by default on SDK 2.x, with v1 only as a same-process fallback", async () => {
    const { client, f } = await session();
    expect(client.protocol).toBe(2);
    expect(f.spawns).toBe(1);
    const v1 = await session({ firstInit: { error: -32022 } });
    expect([v1.client.protocol, v1.f.spawns]).toEqual([1, 1]);
  });

  it("C4/C5: sends only advertised MCP transports and refuses a relative stdio command before sending", async () => {
    const { client, f } = await session({ caps: { mcpStdio: false } });
    const servers: McpServerSpec[] = [
      { type: "stdio", name: "ide", command: "/usr/bin/ide-mcp", args: [], env: [] },
      { type: "http", name: "web", url: "https://mcp.example/x", headers: [] },
    ];
    await client.newSession({ cwd: "/w", mcpServers: servers });
    expect(f.stats.setups.at(-1)?.mcpServers).toEqual([{ type: "http", name: "web", url: "https://mcp.example/x", headers: [] }]);

    const full = await session();
    const sent = full.f.stats.setups.length;
    await expect(
      full.client.newSession({ cwd: "/w", mcpServers: [{ type: "stdio", name: "npx", command: "npx", args: [], env: [] }] }),
    ).rejects.toThrow(/absolute/);
    await expect(full.client.newSession({ cwd: "/w", mcpServers: [servers[1], servers[1]] })).rejects.toThrow(/Duplicate/);
    expect(full.f.stats.setups.length).toBe(sent);
  });

  it("C6: sends additionalDirectories only when advertised", async () => {
    const off = await session({ caps: { additionalDirectories: false } });
    await off.client.newSession({ cwd: "/w", additionalDirectories: ["/lib"], mcpServers: [] });
    expect(off.f.stats.setups.at(-1)).not.toHaveProperty("additionalDirectories");
    const on = await session();
    await on.client.newSession({ cwd: "/w", additionalDirectories: ["/lib"], mcpServers: [] });
    expect(on.f.stats.setups.at(-1)?.additionalDirectories).toEqual(["/lib"]);
  });

  it("C7/C10: prompt resolves on insertion; the turn ends with an idle state, a missing stopReason stays null", async () => {
    const { client, rec, sessionId } = await session();
    const { messageId } = await client.prompt(sessionId, [{ type: "text", text: "session_updates" }], { idempotencyKey: "k" });
    expect(messageId).toBeTruthy();
    const states = of(rec.events, "state", sessionId).map((e) => e.state);
    expect(states).toEqual(["running"]);
    const idle = await rec.idle(sessionId);
    expect(idle.stopReason).toBeNull();
  });

  it("C8 (O3): a v2 prompt during active work is inserted, not refused", async () => {
    const { client, rec, sessionId } = await session();
    await client.prompt(sessionId, [{ type: "text", text: "wait_for_cancel" }], { idempotencyKey: "a" });
    const second = client.prompt(sessionId, [{ type: "text", text: "echo later" }], { idempotencyKey: "b" });
    client.cancel(sessionId);
    await expect(second).resolves.toMatchObject({ messageId: expect.any(String) });
    await rec.until((e) => e.t === "message.chunk" && e.block.type === "text" && e.block.text === "later");
  });

  it("C9: passes the idempotencyKey; a retry with the same key returns the same message", async () => {
    const { client, f, sessionId } = await session();
    const a = await client.prompt(sessionId, [{ type: "text", text: "echo once" }], { idempotencyKey: "same" });
    const b = await client.prompt(sessionId, [{ type: "text", text: "echo once" }], { idempotencyKey: "same" });
    expect(b.messageId).toBe(a.messageId);
    expect(f.stats.prompts.map((p) => p.idempotencyKey)).toEqual(["same", "same"]);
  });

  it("C11: keeps chunks keyed by kind and messageId, interleaved", async () => {
    const { client, rec, sessionId } = await session();
    const { events } = await turn(client, rec, sessionId, "session_updates");
    const chunks = of(events, "message.chunk").map((e) => `${e.kind}:${e.messageId}:${e.block.type === "text" ? e.block.text : e.block.type}`);
    expect(chunks).toEqual(["agent:m1:A1 ", "thought:m1:thinking", "agent:m2:B1 ", "agent:m1:A2", "agent:m3:unsupported"]);
    expect(of(events, "message.upsert").find((e) => e.messageId === "m2")).toMatchObject({ kind: "agent", content: null });
  });

  it("C12/C16/C17/C31: tool statuses, appended content, whole structured diffs and _meta patches", async () => {
    const { client, rec, sessionId } = await session();
    const { events } = await turn(client, rec, sessionId, "tool_calls");
    const upserts = of(events, "tool.upsert").filter((e) => e.toolCallId === "t1");
    expect(upserts.map((e) => e.patch.status)).toEqual(["pending", "paused", "in_progress", "completed"]);
    expect(upserts[0].patch).toMatchObject({ canCancel: true, meta: { a: 1, b: 2 }, locations: [{ path: "/w/a.ts" }] });
    expect(upserts[0].patch.locations?.[0]).not.toHaveProperty("line");
    expect(upserts[1].patch.meta).toEqual({ a: null });
    expect(upserts[3].patch.canCancel).toBe(false);
    const content = of(events, "tool.content").map((e) => e.item);
    expect(content[0]).toEqual({ type: "content", content: { type: "text", text: "working" } });
    expect(content[1]).toMatchObject({
      type: "diff",
      changes: [
        { operation: "modify", path: "/w/a.ts" },
        { operation: "move", oldPath: "/w/b.ts", path: "/w/c.ts" },
        { operation: "add", path: "/w/img.png", fileType: "binary" },
      ],
      patch: { format: "git_patch", text: expect.stringContaining("@@ -9 +9 @@") },
    });
  });

  it("C14: cancels tools and terminals only while advertised, and carries the background list", async () => {
    const { client, rec, sessionId } = await session();
    await turn(client, rec, sessionId, "cancellable");
    await client.cancelTool!(sessionId, "t5");
    await client.cancelTerminal!(sessionId, "tc1");
    await rec.until((e) => e.t === "tool.upsert" && e.toolCallId === "t5" && e.patch.status === "cancelled");
    await rec.until((e) => e.t === "terminal.update" && e.terminalId === "tc1" && !!e.patch.exitStatus);
    await expect(client.cancelTool!(sessionId, "t5")).rejects.toThrow(/cannot be cancelled/);

    const { idle } = await turn(client, rec, sessionId, "background");
    expect(idle.background).toEqual([{ type: "terminal", terminalId: "bg1" }]);
    const last = await rec.until((e) => e.t === "state" && e.sessionId === sessionId && Array.isArray(e.background) && e.background.length === 0);
    expect(last).toMatchObject({ state: "idle" });
  });

  it("C15: decodes base64 terminal output per terminal, across split UTF-8, without clipboard or query escapes", async () => {
    const { client, rec, sessionId } = await session();
    const { events } = await turn(client, rec, sessionId, "terminal");
    const text = of(events, "terminal.chunk").map((e) => e.text).join("");
    expect(text).toBe("héllo ✓\n\u001b[31mred\u001b[0m done");
    const updates = of(events, "terminal.update");
    expect(updates[0].patch).toEqual({ command: "echo hi", cwd: "/w", size: { cols: 80, rows: 24 }, canCancel: true });
    expect(updates[1]).toMatchObject({ output: "snapshot ✓", patch: { exitStatus: { exitCode: 0, signal: null } } });
  });

  it("C18/C19: the permission title never retitles the tool, and $/cancel_request dismisses the ask", async () => {
    let ask: PermissionAsk | undefined;
    let aborted: (() => void) | undefined;
    const sawAbort = new Promise<void>((r) => (aborted = r));
    const h: ClientHandlers = {
      ...allowAll,
      requestPermission: (req, signal) => {
        ask = req;
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted?.();
            resolve({ outcome: "cancelled" });
          }),
        );
      },
    };
    const { client, rec, sessionId, f } = await session({}, h);
    await client.prompt(sessionId, [{ type: "text", text: "permission" }], { idempotencyKey: "p" });
    await rec.until((e) => e.t === "tool.upsert" && e.toolCallId === "t1" && "rawInput" in e.patch);
    expect(ask).toMatchObject({ title: "Allow writing a.txt?", subject: { type: "tool_call", toolCallId: "t1" } });
    client.cancel(sessionId);
    await sawAbort;
    await rec.until((e) => e.t === "message.chunk" && e.block.type === "text" && e.block.text === "permission:cancelled");
    expect(f.stats.cancelledRequests).toBe(1);
    const titles = of(rec.events, "tool.upsert").filter((e) => e.toolCallId === "t1" && "title" in e.patch).map((e) => e.patch.title);
    expect(titles).toEqual(["Write file"]);
  });

  it("C20/C21/C27: setup responses replace commands and options; only type command is kept; options set by id or boolean", async () => {
    const { client, setup, sessionId } = await session();
    expect(setup.commands).toEqual([{ name: "review", description: "Review the changes", inputHint: "what to review" }]);
    expect(setup.configOptions.map((o) => `${o.configId}:${o.type}`)).toEqual(["mode:select", "fast:boolean"]);
    const after = await client.setConfigOption(sessionId, "fast", true);
    expect(after.find((o) => o.configId === "fast")?.currentValue).toBe(true);
    const mode = await client.setConfigOption(sessionId, "mode", "code");
    expect(mode.find((o) => o.configId === "mode")?.currentValue).toBe("code");
  });

  it("C22: registers subagents and attributes their traffic to the child", async () => {
    const { client, rec, sessionId } = await session();
    const { events } = await turn(client, rec, sessionId, "subagent");
    const child = `${sessionId}.c1`;
    const subs = of(events, "subagent");
    expect(subs[0]).toMatchObject({ parentSessionId: sessionId, childSessionId: child, patch: { title: "Helper", state: "running", canCancel: true } });
    expect(subs[1].patch).toMatchObject({ state: "idle", stopReason: "end_turn", canCancel: false });
    expect(of(events, "message.chunk", child)).toHaveLength(1);
    expect(of(events, "session.message")[0]).toMatchObject({ from: child, to: sessionId, content: [{ type: "text", text: "result" }] });
  });

  it("C23: a replaying resume ends at replay_complete, and its absence is reported as truncation", async () => {
    const { client, rec, sessionId } = await session();
    await turn(client, rec, sessionId, "echo hello");
    const from = rec.events.length;
    const setup = await client.resume({ sessionId, cwd: "/w", mcpServers: [], replay: true });
    expect(setup.replayTruncated).toBeUndefined();
    expect(setup.state).toBe("idle");
    expect(rec.events.slice(from).map((e) => e.t)).toContain("replay.complete");

    const cut = await session({ omitReplayComplete: true });
    await turn(cut.client, cut.rec, cut.sessionId, "echo hello");
    const truncated = await cut.client.resume({ sessionId: cut.sessionId, cwd: "/w", mcpServers: [], replay: true });
    expect(truncated.replayTruncated).toBe(true);
  });

  it("C24/C25: pages through an empty-string cursor; close and delete of an unknown session succeed", async () => {
    const { client } = await session();
    await client.newSession({ cwd: "/w", mcpServers: [] });
    const ids: string[] = [];
    for await (const s of client.list({})) ids.push(s.sessionId);
    expect(ids).toHaveLength(2);
    await expect(client.close("nope")).resolves.toBeUndefined();
    await expect(client.delete!("nope")).resolves.toBeUndefined();
  });

  it("C26: login, logout, auth/status and auth/status_update", async () => {
    const { client } = await session({ authRequired: true }).catch(() => ({ client: undefined }));
    expect(client).toBeUndefined(); // newSession is refused while unauthenticated

    const f = fakeLaunch({ authRequired: true });
    const c = await f.launch();
    const updates: string[] = [];
    c.onAuthStatus((s) => updates.push(s.state));
    expect((await c.authStatus!()).state).toBe("unauthenticated");
    await c.login("login");
    expect(updates).toContain("authenticated");
    expect((await c.authStatus!()).state).toBe("authenticated");
    await c.logout!();
    expect((await c.authStatus!()).state).toBe("unauthenticated");
  });

  it("C28/C29: plans, notices, compaction, usage patches and session info; unknown updates are dropped", async () => {
    const { client, rec, sessionId } = await session();
    const { events } = await turn(client, rec, sessionId, "session_updates");
    expect(of(events, "plan.upsert").map((e) => e.body)).toEqual([
      { type: "items", items: [{ content: "step", priority: "high", status: "pending" }] },
      { type: "markdown", markdown: "# Plan", path: "/w/PLAN.md" },
    ]);
    expect(of(events, "plan.remove")[0].planId).toBe("p1");
    expect(of(events, "usage")[0].patch).toEqual({ used: 10 });
    expect(of(events, "info")[0]).toMatchObject({ title: "Fixing tests" });
    expect(of(events, "notice")[0]).toMatchObject({ level: "warning", text: "Rate limited", description: "slow down" });
    expect(of(events, "compaction")[0].patch).toEqual({ status: "in_progress" });
    expect(of(events, "compaction.chunk")).toHaveLength(1);
    const kinds = new Set(events.map((e) => e.t));
    expect([...kinds].every((t) => !t.startsWith("_"))).toBe(true);
  });

  it("O4: keeps error.data verbatim on a failed turn", async () => {
    const { client, rec, sessionId } = await session();
    const { idle } = await turn(client, rec, sessionId, "fail");
    expect(idle).toMatchObject({ stopReason: "error", error: { code: -32603, message: "model overloaded", data: { retryAfter: 3 } } });
  });

  it("elicitation: a form ask reaches the handler and its answer reaches the agent", async () => {
    const { client, rec, sessionId } = await session();
    const { events } = await turn(client, rec, sessionId, "elicit");
    expect(of(events, "message.chunk").map((e) => (e.block.type === "text" ? e.block.text : ""))).toContain("elicit:accept");
  });
});

describe("ACP v1, upgraded to the same model", () => {
  const v1 = (o: FakeOptions = {}, h?: ClientHandlers) => session({ versions: [1], ...o }, h);

  it("synthesizes turn states and message ids around the prompt RPC", async () => {
    const { client, rec, sessionId } = await v1();
    expect(client.protocol).toBe(1);
    const { idle, events } = await turn(client, rec, sessionId, "thoughts");
    expect(idle.stopReason).toBe("end_turn");
    const chunks = of(events, "message.chunk");
    const [thought, one, two, three] = chunks;
    expect(thought.kind).toBe("thought");
    expect(one.messageId).toBe(two.messageId);
    expect(new Set([thought.messageId, one.messageId, three.messageId]).size).toBe(3);
    expect(of(events, "state").map((e) => e.state)).toEqual(["running", "idle"]);
  });

  it("maps the legacy plan entries and markdown plan paths", async () => {
    const { client, rec, sessionId } = await v1();
    const { events } = await turn(client, rec, sessionId, "plan");
    expect(of(events, "plan.upsert").map((e) => [e.planId, e.body])).toEqual([
      ["plan", { type: "items", items: [{ content: "one", priority: "high", status: "pending" }] }],
      ["pm", { type: "markdown", markdown: "# Plan", path: "/w/PLAN.md" }],
    ]);
  });

  it("maps v1 tool calls and full-text diffs", async () => {
    const { client, rec, sessionId } = await v1();
    const { events } = await turn(client, rec, sessionId, "tool_calls");
    const [created, done] = of(events, "tool.upsert");
    expect(created.patch).toMatchObject({ title: "Edit a.ts", status: "pending", locations: [{ path: "/w/a.ts", line: 3 }] });
    expect(done.patch.content?.[0]).toEqual({
      type: "diff",
      changes: [{ operation: "modify", path: "/w/a.ts" }],
      patch: null,
      v1Text: { path: "/w/a.ts", oldText: "x", newText: "y" },
    });
  });

  it("reports a failed prompt as an idle error with data", async () => {
    const { client, rec, sessionId } = await v1();
    const { idle } = await turn(client, rec, sessionId, "fail");
    expect(idle).toMatchObject({ stopReason: null, error: { code: -32603, message: expect.stringContaining("model overloaded"), data: { detail: "boom" } } });
  });

  it("turns modes into a config option set through session/set_mode", async () => {
    const { client, setup, sessionId, f } = await v1();
    const mode = setup.configOptions.find((o) => o.category === "mode");
    expect(mode).toMatchObject({ type: "select", currentValue: "ask" });
    const after = await client.setConfigOption(sessionId, mode!.configId, "code");
    expect(after.find((o) => o.category === "mode")?.currentValue).toBe("code");
    expect(f.stats.calls).toContain("session/set_mode");
    expect(setup.configOptions.find((o) => o.configId === "model")).toBeTruthy();
  });

  it("O3: steers through _session/steering when advertised, and refuses a busy prompt otherwise", async () => {
    const { client, f, sessionId } = await v1();
    expect(client.protocol).toBe(1);
    await client.prompt(sessionId, [{ type: "text", text: "wait_for_cancel" }], { idempotencyKey: "a" });
    await client.prompt(sessionId, [{ type: "text", text: "steer me" }], { idempotencyKey: "b" });
    expect(f.stats.steered).toEqual(["steer me"]);
    client.cancel(sessionId);

    const plain = await v1({ steering: false });
    await plain.client.prompt(plain.sessionId, [{ type: "text", text: "wait_for_cancel" }], { idempotencyKey: "a" });
    await expect(plain.client.prompt(plain.sessionId, [{ type: "text", text: "x" }], { idempotencyKey: "b" })).rejects.toThrow(/already running/);
    plain.client.cancel(plain.sessionId);
  });

  it("C18: the permission prompt keeps the tool's identity and answers the agent", async () => {
    let ask: PermissionAsk | undefined;
    const { client, rec, sessionId } = await v1({}, { ...allowAll, requestPermission: (r) => ((ask = r), allowAll.requestPermission(r, new AbortController().signal)) });
    const { events } = await turn(client, rec, sessionId, "permission");
    expect(ask).toMatchObject({ title: "Write a.txt", subject: { type: "tool_call", toolCallId: "t1" } });
    expect(of(events, "message.chunk").map((e) => (e.block.type === "text" ? e.block.text : ""))).toContain("permission:selected");
  });
});
