import { describe, expect, it } from "vitest";
import type { Entry, SessionState } from "../../src/protocol";
import { CANCEL_GRACE_MS } from "../../src/engine/turns";
import { FakeChanges, FakeClient, byKey, harness, kindsOf, settle } from "./fakes";

const userEntry = (entries: readonly Entry[]) => entries.find((e) => e.kind === "user_message") as Extract<Entry, { kind: "user_message" }>;

describe("turn state", () => {
  it("derives busy from state events: only idle is idle", async () => {
    const t = await harness();
    const busy = () => t.reg.get("T")!.turns.busy;
    const seen: [SessionState, boolean][] = [];
    for (const s of ["running", "requires_action", "unknown", "idle"] as SessionState[]) {
      t.state(s);
      seen.push([t.slice()!.state, busy()]);
    }
    expect(seen).toEqual([
      ["running", true],
      ["requires_action", true],
      ["unknown", true],
      ["idle", false],
    ]);
  });

  it("surfaces requires_action and agent-started work in thread activity", async () => {
    const t = await harness();
    t.state("running");
    expect(t.reg.activity()).toEqual([expect.objectContaining({ state: "running" })]);
    t.state("requires_action");
    expect(t.reg.activity()).toEqual([expect.objectContaining({ state: "needs_input" })]);
    t.state("idle");
    expect(t.reg.activity()).toEqual([expect.objectContaining({ state: "done" })]);
    t.reg.markSeen("T");
    expect(t.reg.activity()).toEqual([]);
  });

  it("treats a missing stop reason as idle with no verdict, and repeated idles as one completion", async () => {
    const changes = new FakeChanges();
    const t = await harness({ changes });
    t.state("running");
    t.state("idle");
    t.state("idle", { stopReason: "max_tokens" });
    await settle();
    expect(t.slice()!.state).toBe("idle");
    expect(t.slice()!.stopReason).toBeNull();
    expect(kindsOf(t.entries())).not.toContain("notice");
    expect(changes.calls.filter((c) => c.startsWith("finish"))).toHaveLength(1);
  });

  it("turns stop reasons into notices", async () => {
    const t = await harness();
    t.state("running");
    t.state("idle", { stopReason: "max_tokens" });
    t.state("running");
    t.state("idle", { stopReason: "error", error: { message: "Rate limited" } });
    const notices = t.entries().filter((e) => e.kind === "notice");
    expect(notices.map((n) => n.kind === "notice" && [n.level, n.text])).toEqual([
      ["warning", "The agent hit its output limit. Send a message to continue."],
      ["error", "Rate limited"],
    ]);
    expect(t.reg.activity()).toEqual([expect.objectContaining({ state: "failed" })]);
  });
});

describe("sending", () => {
  it("awaits the change fence before the prompt goes out, and records the turn's changes", async () => {
    const changes = new FakeChanges(false);
    changes.files = [{ path: "/w/a.ts", operation: "modify", add: 1, del: 0, attribution: "session" }];
    const t = await harness({ changes });
    const sent = await t.reg.send("T", { text: "fix it" });
    expect(sent).toMatchObject({ status: "sent" });
    expect(userEntry(t.entries())).toMatchObject({ delivery: "sending", parts: [{ type: "text", text: "fix it" }] });
    await settle();
    expect(t.client.prompts).toHaveLength(0);
    changes.openFence();
    await settle();
    expect(t.client.prompts).toHaveLength(1);
    expect(userEntry(t.entries())).toMatchObject({ delivery: "inserted", messageId: "m1" });

    t.state("running");
    t.state("idle", { stopReason: "end_turn" });
    await settle();
    expect(changes.calls).toEqual(["begin " + t.sessionId, "fenced", "finish turn1"]);
    expect(byKey(t.entries(), "changes:turn1")).toMatchObject({ kind: "changes", files: changes.files });
  });

  it("closes the turn and drains the queue when idle arrives before the prompt's answer", async () => {
    const changes = new FakeChanges();
    const client = new FakeClient();
    client.autoInsert = undefined;
    const t = await harness({ changes }, client);
    await t.reg.send("T", { text: "one" });
    await settle();
    t.state("running");
    expect(await t.reg.send("T", { text: "two" })).toMatchObject({ status: "queued" });
    t.state("idle", { stopReason: "end_turn" });
    client.prompts[0].answer.resolve({ messageId: "agent-1" });
    await settle();
    expect(changes.calls).toContain("finish turn1");
    expect(client.prompts).toHaveLength(2);
    expect(t.reg.get("T")!.queue.items).toHaveLength(0);
  });

  it("gives a turn the agent starts before the prompt's answer a fence of its own", async () => {
    const changes = new FakeChanges();
    const client = new FakeClient();
    client.autoInsert = undefined;
    const t = await harness({ changes }, client);
    await t.reg.send("T", { text: "one" });
    await settle();
    t.state("running");
    t.state("idle");
    t.state("running");
    await settle();
    client.prompts[0].answer.resolve({ messageId: "agent-1" });
    t.state("idle");
    await settle();
    expect(changes.calls.filter((c) => c.startsWith("begin"))).toHaveLength(2);
    expect(changes.calls.filter((c) => c.startsWith("finish"))).toEqual(["finish turn1", "finish turn2"]);
  });

  it("still records a turn's changes when the agent exits mid-turn", async () => {
    const changes = new FakeChanges();
    changes.files = [{ path: "/w/a.ts", operation: "modify", add: 1, del: 0, attribution: "session" }];
    const t = await harness({ changes });
    await t.reg.send("T", { text: "fix it" });
    await settle();
    t.state("running");
    t.client.exit();
    await settle();
    expect(changes.calls).toEqual(["begin " + t.sessionId, "fenced", "finish turn1"]);
    expect(byKey(t.entries(), "changes:turn1")).toMatchObject({ kind: "changes", files: changes.files });
  });

  it("keeps queued prompts when the agent exits mid-turn, and sends them once a session is bound again", async () => {
    const t = await harness();
    await t.reg.send("T", { text: "one" });
    await settle();
    t.state("running");
    expect(await t.reg.send("T", { text: "two" })).toMatchObject({ status: "queued" });
    // The client reports the turn over as it dies, then the exit.
    t.state("idle", { error: { message: "The agent process exited" } });
    t.client.exit();
    await settle();
    expect(t.reg.get("T")!.queue.items).toEqual([expect.objectContaining({ text: "two", state: "queued" })]);
    expect(t.client.prompts).toHaveLength(1);

    const again = new FakeClient();
    await t.reg.resume("T", again, { agentId: "a", cwd: "/w", mcpServers: [], sessionId: t.sessionId, replay: false });
    await settle();
    expect(again.prompts).toHaveLength(1);
    expect(t.reg.get("T")!.queue.items).toEqual([]);
  });

  it("reuses the idempotency key on retry, and never resends a lost prompt by itself", async () => {
    const client = new FakeClient();
    client.autoInsert = undefined;
    const t = await harness({}, client);
    await t.reg.send("T", { text: "hello" });
    await settle();
    client.prompts[0].answer.reject(new Error("connection closed"));
    await settle();
    const failed = userEntry(t.entries());
    expect(failed.delivery).toBe("failed");
    expect(t.reg.get("T")!.turns.failure(failed.key)).toEqual({ lost: true });
    expect(t.entries().some((e) => e.kind === "notice" && e.text.includes("may or may not have received"))).toBe(true);
    expect(client.prompts).toHaveLength(1);

    expect(t.reg.retry("T", failed.key)).toBe(true);
    await settle();
    expect(client.prompts).toHaveLength(2);
    expect(client.prompts[1].idempotencyKey).toBe(client.prompts[0].idempotencyKey);
    client.prompts[1].answer.resolve({ messageId: "agent-1" });
    await settle();
    expect(userEntry(t.entries())).toMatchObject({ delivery: "inserted", messageId: "agent-1" });
  });

  it("marks a prompt the agent refused as failed but not lost", async () => {
    const client = new FakeClient();
    client.autoInsert = undefined;
    const t = await harness({}, client);
    await t.reg.send("T", { text: "hello" });
    await settle();
    client.prompts[0].answer.reject(Object.assign(new Error("Invalid params"), { code: -32602 }));
    await settle();
    expect(t.reg.get("T")!.turns.failure(userEntry(t.entries()).key)).toEqual({ lost: false });
  });

  it("does not show the agent's echo of a prompt as a second message", async () => {
    const client = new FakeClient();
    client.autoInsert = undefined;
    const t = await harness({}, client);
    await t.reg.send("T", { text: "hello" });
    await settle();
    client.emit({ t: "message.chunk", sessionId: t.sessionId, kind: "user", messageId: "agent-1", block: { type: "text", text: "hello" } });
    client.prompts[0].answer.resolve({ messageId: "agent-1" });
    await settle();
    expect(kindsOf(t.entries())).toEqual(["user_message"]);
  });

  it("rejects a send with nothing the agent can take", async () => {
    const client = new FakeClient(2, { ...new FakeClient().caps, image: false });
    const t = await harness({}, client);
    const r = await t.reg.send("T", { text: " ", attachments: [{ uri: "file:///a.png", name: "a.png", kind: "image", data: "AA==", mimeType: "image/png" }] });
    expect(r).toEqual({ status: "rejected", reason: "a.png: This agent doesn't support images." });
    expect(t.entries()).toEqual([]);
  });
});

describe("message identity", () => {
  it("starts a new reply when the agent reuses a message id in a later turn", async () => {
    const t = await harness();
    const say = (text: string) =>
      t.client.emit({ t: "message.chunk", sessionId: t.sessionId, kind: "agent", messageId: "a1", block: { type: "text", text } });
    const replies = () => t.entries().filter((e) => e.kind === "agent_message").map((e) => e.kind === "agent_message" && e.parts);

    await t.reg.send("T", { text: "first" });
    await settle();
    t.state("running");
    say("one, ");
    say("two");
    t.state("idle", { stopReason: "end_turn" });
    await settle();

    await t.reg.send("T", { text: "second" });
    await settle();
    t.state("running");
    say("three");
    t.state("idle", { stopReason: "end_turn" });
    await settle();

    expect(replies()).toEqual([[{ type: "text", text: "one, two" }], [{ type: "text", text: "three" }]]);
    expect(kindsOf(t.entries())).toEqual(["user_message", "agent_message", "user_message", "agent_message"]);
  });

  it("still lets a whole-message update edit an earlier turn's reply", async () => {
    const t = await harness();
    await t.reg.send("T", { text: "first" });
    await settle();
    t.client.emit({ t: "message.chunk", sessionId: t.sessionId, kind: "agent", messageId: "a1", block: { type: "text", text: "draft" } });
    await t.reg.send("T", { text: "second" });
    await settle();
    t.client.emit({ t: "message.upsert", sessionId: t.sessionId, kind: "agent", messageId: "a1", content: [{ type: "text", text: "final" }] });
    const replies = t.entries().filter((e) => e.kind === "agent_message");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ parts: [{ type: "text", text: "final" }] });
  });
});

describe("cancel ladder", () => {
  it("cancels, stops foreground tools locally, and flags the session unresponsive after the grace period", async () => {
    const t = await harness();
    t.state("running");
    for (const id of ["fg", "bg"]) t.client.emit({ t: "tool.upsert", sessionId: t.sessionId, toolCallId: id, patch: { status: "in_progress" } });
    t.state("running", { background: [{ type: "tool_call", toolCallId: "bg" }] });

    t.reg.cancel("T");
    expect(t.client.cancels).toEqual([t.sessionId]);
    expect(byKey(t.entries(), "tool_call:fg")).toMatchObject({ status: "cancelled" });
    expect(byKey(t.entries(), "tool_call:bg")).toMatchObject({ status: "in_progress" });

    t.clock.advance(CANCEL_GRACE_MS - 1);
    expect(t.slice()!.unresponsive).toBeUndefined();
    t.clock.advance(1);
    expect(t.slice()!.unresponsive).toBe(true);
    expect(t.slice()!.state).toBe("running");

    t.state("idle", { stopReason: "cancelled" });
    expect(t.slice()!.unresponsive).toBeUndefined();
  });

  it("marks a stopped turn in the transcript", async () => {
    const t = await harness();
    t.state("running");
    t.reg.cancel("T");
    t.state("idle", { stopReason: "cancelled" });
    const notices = t.entries().filter((e) => e.kind === "notice");
    expect(notices.map((n) => n.kind === "notice" && [n.level, n.text])).toEqual([["info", "Stopped."]]);
  });

  it("does not flag a session that goes idle in time", async () => {
    const t = await harness();
    t.state("running");
    t.reg.cancel("T");
    t.state("idle", { stopReason: "cancelled" });
    t.clock.advance(CANCEL_GRACE_MS * 2);
    expect(t.slice()!.unresponsive).toBeUndefined();
    expect(t.clock.pending()).toBe(0);
  });
});
