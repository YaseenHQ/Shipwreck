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
  return { reg, client, sessionId, entries, ask };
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

    expect(t.reg.answerPermission("T", "permission:r1", "once")).toBe(true);
    await expect(answer).resolves.toEqual({ outcome: "selected", optionId: "once" });
    expect(toastSignal?.aborted).toBe(true);
    // The toast answering late changes nothing.
    toast.resolve({ outcome: "selected", optionId: "no" });
    await settle();
    expect(byKey(t.entries(), "permission:r1")).toMatchObject({ outcome: { outcome: "selected", optionId: "once" } });
    expect(t.reg.broker.pendingIn("T")).toBe(0);
  });

  it("lets the notification answer for the card", async () => {
    const t = await open({ mirror: () => Promise.resolve({ outcome: "selected", optionId: "no" }) });
    await expect(t.reg.handlers.requestPermission(t.ask(), new AbortController().signal)).resolves.toEqual({
      outcome: "selected",
      optionId: "no",
    });
    expect(byKey(t.entries(), "permission:r1")).toMatchObject({ outcome: { outcome: "selected", optionId: "no" } });
  });

  it("dismisses the card as cancelled when the request is aborted", async () => {
    const t = await open();
    const abort = new AbortController();
    const answer = t.reg.handlers.requestPermission(t.ask(), abort.signal);
    abort.abort();
    await expect(answer).resolves.toEqual({ outcome: "cancelled" });
    expect(byKey(t.entries(), "permission:r1")).toMatchObject({ outcome: { outcome: "cancelled" } });
    expect(t.reg.answerPermission("T", "permission:r1", "once")).toBe(false);
  });

  it("routes a subagent's request to the parent's thread", async () => {
    const t = await open();
    t.client.emit({ t: "subagent", parentSessionId: t.sessionId, childSessionId: "kid", patch: { title: "Helper" } });
    const answer = t.reg.handlers.requestPermission(t.ask("r9", "kid"), new AbortController().signal);
    expect(byKey(t.entries(), "permission@kid:r9")).toMatchObject({ kind: "permission", sessionId: "kid" });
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
    expect(byKey(t.entries(), "permission:r1")).toBeUndefined();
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
    expect(byKey(t.entries(), "elicitation:e1")).toMatchObject({ outcome: "completed" });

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
    expect(t.reg.answerElicitation("T", "elicitation:f", { action: "accept", content: { name: "x" } })).toBe(true);
    await expect(form).resolves.toEqual({ action: "accept", content: { name: "x" } });
    expect(byKey(t.entries(), "elicitation:f")).toMatchObject({ outcome: "accepted" });
  });
});
