import { describe, expect, it } from "vitest";
import type { Entry, PermissionAnswer, PermissionAsk } from "../../src/protocol";
import { SessionRegistry, type EngineDeps } from "../../src/engine/sessions";
import { FakeClock } from "../helpers/fakeClock";
import { FakeClient, MemoryStore, byKey, deferred, settle } from "./fakes";

const options = [
  { optionId: "once", name: "Allow", kind: "allow_once" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];

async function open(over: Partial<EngineDeps> = {}) {
  const store = new MemoryStore();
  let n = 0;
  const reg = new SessionRegistry({
    clock: new FakeClock(),
    store,
    settings: () => ({ autoApprove: "never", allowedCommands: [] }),
    newId: () => `id${++n}`,
    ...over,
  });
  const client = new FakeClient();
  await reg.open("T");
  const { sessionId } = await reg.start("T", client, { agentId: "a", cwd: "/w", mcpServers: [] });
  const entries = () => store.entries.get("T") ?? [];
  const ask = (requestId = "r1", sid = sessionId): PermissionAsk => ({ sessionId: sid, requestId, title: "Edit file", options });
  /** The newest card for a request id; card keys are minted, not derived from the id. */
  const card = (requestId = "r1"): Entry | undefined =>
    [...entries()].reverse().find((e) => (e.kind === "permission" || e.kind === "elicitation") && e.requestId === requestId);
  const keyOf = (requestId = "r1") => card(requestId)!.key;
  return { reg, client, store, sessionId, entries, ask, card, keyOf };
}

describe("interaction broker", () => {
  it("puts the card in the transcript before the notification, and the first answer wins", async () => {
    let cardAtToast: Entry | undefined;
    const toast = deferred<PermissionAnswer | undefined>();
    let toastSignal: AbortSignal | undefined;
    const t = await open({
      mirror: (card, signal) => {
        cardAtToast = byKey(t.entries(), card.entry.key);
        toastSignal = signal;
        return toast.promise;
      },
    });
    const answer = t.reg.handlers.requestPermission(t.ask(), new AbortController().signal);
    expect(cardAtToast?.kind).toBe("permission");
    expect(t.reg.broker.pendingIn("T")).toBe(1);

    expect(t.reg.answerPermission("T", t.keyOf(), "once")).toBe(true);
    await expect(answer).resolves.toEqual({ outcome: "selected", optionId: "once" });
    expect(toastSignal?.aborted).toBe(true);
    // The toast answering late changes nothing.
    toast.resolve({ outcome: "selected", optionId: "no" });
    await settle();
    expect(t.card()).toMatchObject({ outcome: { outcome: "selected", optionId: "once" } });
    expect(t.reg.broker.pendingIn("T")).toBe(0);
  });

  it("lets the notification answer for the card", async () => {
    const t = await open({ mirror: () => Promise.resolve({ outcome: "selected", optionId: "no" }) });
    await expect(t.reg.handlers.requestPermission(t.ask(), new AbortController().signal)).resolves.toEqual({
      outcome: "selected",
      optionId: "no",
    });
    expect(t.card()).toMatchObject({ outcome: { outcome: "selected", optionId: "no" } });
  });

  it("dismisses the card as cancelled when the request is aborted", async () => {
    const t = await open();
    const abort = new AbortController();
    const answer = t.reg.handlers.requestPermission(t.ask(), abort.signal);
    abort.abort();
    await expect(answer).resolves.toEqual({ outcome: "cancelled" });
    expect(t.card()).toMatchObject({ outcome: { outcome: "cancelled" } });
    expect(t.reg.answerPermission("T", t.keyOf(), "once")).toBe(false);
  });

  it("keeps an answered card when a resumed agent reuses its request id", async () => {
    const t = await open();
    const first = t.reg.handlers.requestPermission(t.ask("0"), new AbortController().signal);
    t.reg.answerPermission("T", t.keyOf("0"), "once");
    await first;
    t.client.emit({ t: "message.chunk", sessionId: t.sessionId, kind: "agent", messageId: "later", block: { type: "text", text: "done" } });
    const client = new FakeClient();
    await t.reg.resume("T", client, { agentId: "a", cwd: "/w", mcpServers: [], sessionId: t.sessionId, replay: false });
    void t.reg.handlers.requestPermission(t.ask("0"), new AbortController().signal);
    const cards = t.entries().filter((e) => e.kind === "permission");
    expect(t.entries().map((e) => e.kind)).toEqual(["permission", "agent_message", "permission"]);
    expect(cards.map((c) => c.kind === "permission" && c.outcome)).toEqual([{ outcome: "selected", optionId: "once" }, undefined]);
  });

  it("routes a subagent's request to the parent's thread", async () => {
    const t = await open();
    t.client.emit({ t: "subagent", parentSessionId: t.sessionId, childSessionId: "kid", patch: { title: "Helper" } });
    const answer = t.reg.handlers.requestPermission(t.ask("r9", "kid"), new AbortController().signal);
    expect(t.card("r9")).toMatchObject({ kind: "permission", sessionId: "kid", key: expect.stringMatching(/^permission@kid:/) });
    expect(t.reg.broker.pendingIn("T")).toBe(1);
    expect(t.reg.respondNewest("T", "approve")).toBe(true);
    await expect(answer).resolves.toEqual({ outcome: "selected", optionId: "once" });
  });

  it("answers the newest card from the keyboard", async () => {
    const t = await open();
    const first = t.reg.handlers.requestPermission(t.ask("a"), new AbortController().signal);
    const second = t.reg.handlers.requestPermission(t.ask("b"), new AbortController().signal);
    expect(t.reg.respondNewest("T", "reject")).toBe(true);
    await expect(second).resolves.toEqual({ outcome: "selected", optionId: "no" });
    expect(t.reg.respondNewest("T", "approve")).toBe(true);
    await expect(first).resolves.toEqual({ outcome: "selected", optionId: "once" });
    expect(t.reg.respondNewest("T", "approve")).toBe(false);
  });

  it("answers allow-listed commands without a card", async () => {
    const t = await open({ settings: () => ({ autoApprove: "never", allowedCommands: ["npm test"] }) });
    const req: PermissionAsk = { ...t.ask(), subject: { type: "command", command: "npm test", cwd: "/w" } };
    await expect(t.reg.handlers.requestPermission(req, new AbortController().signal)).resolves.toEqual({ outcome: "selected", optionId: "once" });
    expect(t.card()).toBeUndefined();
  });

  it("dismisses pending cards when the turn is cancelled", async () => {
    const t = await open();
    t.client.emit({ t: "state", sessionId: t.sessionId, state: "running" });
    const answer = t.reg.handlers.requestPermission(t.ask(), new AbortController().signal);
    t.reg.cancel("T");
    await expect(answer).resolves.toEqual({ outcome: "cancelled" });
    expect(t.client.cancels).toEqual([t.sessionId]);
  });

  it("completes a URL elicitation from elicitation/complete, and declines non-web URLs", async () => {
    const t = await open();
    const url = t.reg.handlers.elicit(
      { requestId: "e1", sessionId: t.sessionId, message: "Sign in", mode: "url", elicitationId: "el", url: "https://example.com/login" },
      new AbortController().signal,
    );
    expect(t.reg.activity()).toEqual([expect.objectContaining({ threadId: "T", state: "needs_input" })]);
    t.client.emit({ t: "elicitation.complete", elicitationId: "el" });
    await expect(url).resolves.toEqual({ action: "accept" });
    expect(t.card("e1")).toMatchObject({ outcome: "completed" });

    await expect(
      t.reg.handlers.elicit(
        { requestId: "e2", sessionId: t.sessionId, message: "x", mode: "url", elicitationId: "e2", url: "file:///etc/passwd" },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ action: "decline" });
  });

  it("returns form answers from the card", async () => {
    const t = await open();
    const form = t.reg.handlers.elicit(
      { requestId: "f", sessionId: t.sessionId, message: "Name?", mode: "form", schema: { type: "object", properties: { name: { type: "string" } } } },
      new AbortController().signal,
    );
    expect(t.reg.answerElicitation("T", t.keyOf("f"), { action: "accept", content: { name: "x" } })).toBe(true);
    await expect(form).resolves.toEqual({ action: "accept", content: { name: "x" } });
    expect(t.card("f")).toMatchObject({ outcome: "accepted" });
  });
});
