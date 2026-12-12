import { describe, expect, it } from "vitest";
import type { Entry } from "../../src/protocol";
import { SessionRegistry } from "../../src/engine/sessions";
import { FakeClock } from "../helpers/fakeClock";
import { FakeClient, MemoryStore, harness, settle } from "./fakes";

const texts = (entries: readonly Entry[]) =>
  entries.flatMap((e) => (e.kind === "user_message" ? e.parts.map((p) => (p.type === "text" ? p.text : "")) : []));

describe("prompt queue", () => {
  it("queues sends while the agent works and drains them one per idle, in order", async () => {
    const t = await harness();
    t.state("running");
    expect(await t.reg.send("T", { text: "second" })).toMatchObject({ status: "queued" });
    expect(await t.reg.send("T", { text: "third" })).toMatchObject({ status: "queued" });
    expect(t.store.queues.get("T")!.map((i) => i.text)).toEqual(["second", "third"]);

    t.state("idle");
    await settle();
    expect(texts(t.entries())).toEqual(["second"]);
    expect(t.client.prompts).toHaveLength(1);

    t.state("running");
    t.state("idle");
    await settle();
    expect(texts(t.entries())).toEqual(["second", "third"]);
    expect(t.store.queues.get("T")).toEqual([]);
  });

  it("lets the user edit, reorder and remove queued prompts, and persists each change", async () => {
    const t = await harness();
    t.state("running");
    const ids: string[] = [];
    for (const text of ["a", "b", "c"]) {
      const r = await t.reg.send("T", { text });
      if (r.status === "queued") ids.push(r.itemId);
    }
    expect(t.reg.queueEdit("T", ids[0], "a2")).toBe(true);
    expect(t.reg.queueMove("T", ids[2], 0)).toBe(true);
    expect(t.reg.queueRemove("T", ids[1])).toBe(true);
    expect(t.store.queues.get("T")!.map((i) => i.text)).toEqual(["c", "a2"]);
    expect(t.reg.queueRemove("T", "nope")).toBe(false);
  });

  it("steers a running v2 turn with send-now", async () => {
    const t = await harness();
    t.state("running");
    const r = await t.reg.send("T", { text: "also do this" });
    expect(t.reg.queueSendNow("T", r.status === "queued" ? r.itemId : "")).toBe(true);
    await settle();
    expect(t.client.prompts.map((p) => p.blocks)).toEqual([[{ type: "text", text: "also do this" }]]);
    expect(t.store.queues.get("T")).toEqual([]);
  });

  it("on v1, send-now moves the prompt to the front and sends it when the turn ends", async () => {
    const t = await harness({}, new FakeClient(1));
    t.state("running");
    await t.reg.send("T", { text: "first" });
    const r = await t.reg.send("T", { text: "urgent" });
    t.reg.queueSendNow("T", r.status === "queued" ? r.itemId : "");
    await settle();
    expect(t.client.prompts).toHaveLength(0);
    t.state("idle");
    await settle();
    expect(texts(t.entries())).toEqual(["urgent"]);
  });

  it("marks a queued prompt the agent cannot take as failed and stops there", async () => {
    const client = new FakeClient(2, { ...new FakeClient().caps, image: false });
    const t = await harness({}, client);
    t.state("running");
    await t.reg.send("T", { text: "", attachments: [{ uri: "file:///a.png", name: "a.png", kind: "image", data: "AA==", mimeType: "image/png" }] });
    await t.reg.send("T", { text: "next" });
    t.state("idle");
    await settle();
    expect(t.store.queues.get("T")!.map((i) => [i.text, i.state])).toEqual([
      ["", "failed"],
      ["next", "queued"],
    ]);
    expect(client.prompts).toHaveLength(0);
  });

  it("sends a queue restored from disk once the thread has an idle session", async () => {
    const store = new MemoryStore();
    store.queues.set("T", [{ itemId: "q", text: "left over", attachments: [], createdAt: 0, state: "sending" }]);
    const reg = new SessionRegistry({ clock: new FakeClock(), store, settings: () => ({ autoApprove: "never", allowedCommands: [] }) });
    const client = new FakeClient();
    await reg.open("T");
    await reg.start("T", client, { agentId: "a", cwd: "/w", mcpServers: [] });
    await settle();
    expect(client.prompts.map((p) => p.blocks)).toEqual([[{ type: "text", text: "left over" }]]);
  });
});
