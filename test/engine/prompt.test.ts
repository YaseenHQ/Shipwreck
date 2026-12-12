import { describe, expect, it } from "vitest";
import type { Attachment } from "../../src/types";
import type { AgentProfile, ConfigOption, Entry, ProfileCachePort } from "../../src/protocol";
import { attachmentError, attachmentFromBytes, buildPrompt } from "../../src/engine/prompt";
import { ModelCatalog } from "../../src/engine/models";
import { buildHandoffInput, buildTranscript, handoffPrelude } from "../../src/engine/handoffInput";

const plain = { image: false, embeddedContext: false };
const rich = { image: true, embeddedContext: true };

describe("prompt building", () => {
  it("fences file text for agents without embedded context, and embeds it for the rest", async () => {
    const att: Attachment = { uri: "file:///a.md", name: "a.md", kind: "text-file", text: "has ``` inside", mimeType: "text/markdown" };
    const fenced = await buildPrompt("look", [att], plain);
    expect(fenced.blocks[1]).toEqual({ type: "text", text: "File: a.md\n````\nhas ``` inside\n````" });
    const embedded = await buildPrompt("look", [att], rich);
    expect(embedded.blocks[1]).toEqual({ type: "resource", uri: "file:///a.md", mimeType: "text/markdown", text: "has ``` inside" });
    expect(embedded.parts).toEqual([{ type: "text", text: "look" }, { type: "resource", uri: "file:///a.md", mimeType: "text/markdown", text: "has ``` inside" }]);
  });

  it("sends selections as ranged links with their text, and diagnostics as text", async () => {
    const att: Attachment = {
      uri: "file:///a.ts",
      name: "a.ts",
      kind: "selection",
      range: { startLine: 2, endLine: 4 },
      text: "const x = 1;",
      fileContext: { diagnostics: { error: 3, warning: 0, items: [{ line: 3, severity: "error", code: "TS2322", message: "bad" }] } },
    };
    const r = await buildPrompt("", [att], plain);
    expect(r.blocks).toEqual([
      { type: "text", text: "Problems in a.ts:\nL3 error TS2322 bad\n2 more problems omitted." },
      { type: "resource_link", uri: "file:///a.ts#L2-4", name: "a.ts", mimeType: undefined },
      { type: "text", text: "const x = 1;" },
    ]);
    expect(r.parts).toEqual([{ type: "resource_link", uri: "file:///a.ts#L2-4", name: "a.ts:2-4", mimeType: undefined }]);
  });

  it("reads file text for embedded context, falling back to a link", async () => {
    const att: Attachment = { uri: "file:///b.ts", name: "b.ts", kind: "file" };
    const read = await buildPrompt("", [att], rich, () => Promise.resolve("body"));
    expect(read.blocks).toEqual([{ type: "resource", uri: "file:///b.ts", mimeType: "text/plain", text: "body" }]);
    const missing = await buildPrompt("", [att], rich);
    expect(missing.blocks).toEqual([{ type: "resource_link", uri: "file:///b.ts", name: "b.ts", mimeType: undefined }]);
  });

  it("leaves out what the agent cannot take and says why", async () => {
    const image: Attachment = { uri: "file:///p.png", name: "p.png", kind: "image", data: "AA==", mimeType: "image/png" };
    const rejected: Attachment = { uri: "file:///x.bin", name: "x.bin", kind: "rejected", error: "Binary files aren't supported." };
    const r = await buildPrompt("hi", [image, rejected], plain);
    expect(r.blocks).toEqual([{ type: "text", text: "hi" }]);
    expect(r.warnings).toEqual(["p.png: This agent doesn't support images.", "x.bin: Binary files aren't supported."]);
    expect((await buildPrompt("", [image], rich)).blocks).toEqual([{ type: "image", data: "AA==", mimeType: "image/png" }]);
  });

  it("reads attachments from bytes: images, UTF-8 text, and rejections", () => {
    const png = attachmentFromBytes("file:///i.png", "i.png", new Uint8Array([1, 2, 3]));
    expect(png).toMatchObject({ kind: "image", data: "AQID", mimeType: "image/png" });
    expect(attachmentFromBytes("file:///t.txt", "t.txt", new TextEncoder().encode("héllo"))).toMatchObject({ kind: "text-file", text: "héllo" });
    expect(attachmentFromBytes("file:///b", "b", new Uint8Array([0, 1, 2]))).toMatchObject({ kind: "rejected" });
    expect(attachmentFromBytes("file:///big.txt", "big.txt", new Uint8Array(1024 * 1024 + 1))).toMatchObject({ kind: "rejected", error: "Text file exceeds 1 MB." });
    expect(attachmentError({ uri: "u", name: "n", kind: "image", data: "A".repeat(8 * 1024 * 1024), mimeType: "image/png" }, true)).toBe("Image exceeds 5 MB.");
  });
});

describe("model catalog", () => {
  const profiles = (): ProfileCachePort & { map: Map<string, AgentProfile> } => {
    const map = new Map<string, AgentProfile>();
    return {
      map,
      get: (k) => map.get(k),
      set: (k, p) => {
        map.set(k, p);
        return Promise.resolve();
      },
      delete: (k) => {
        map.delete(k);
        return Promise.resolve();
      },
    };
  };
  const caps = { image: true, audio: false, embeddedContext: true, mcpStdio: true, mcpHttp: false, additionalDirectories: false, delete: false, title: false, authStatus: false, list: true, resume: true };
  const facts = { protocol: 2 as const, caps, authMethods: [] };
  const models: ConfigOption = {
    configId: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "b",
    options: [
      { groupId: "s", name: "Small", options: [{ value: "a", name: "A" }] },
      { groupId: "g", name: "Big", options: [{ value: "b", name: "B", description: "slow" }] },
    ],
  };

  it("keeps the last list per agent version, from real session data", async () => {
    const p = profiles();
    const cat = new ModelCatalog(p, () => 42);
    await cat.note({ agentId: "x", version: "1.0" }, [models], facts, { fresh: true });
    expect(p.map.has("x@1.0")).toBe(true);
    expect(cat.get({ agentId: "x", version: "1.0" })).toEqual({
      agentId: "x",
      status: "ready",
      configId: "model",
      currentValue: "b",
      preferredValue: "b",
      models: [
        { value: "a", name: "A", group: "Small" },
        { value: "b", name: "B", description: "slow", group: "Big" },
      ],
      checkedAt: 42,
    });
    expect(cat.get({ agentId: "x", version: "2.0" })).toBeUndefined();
  });

  it("keeps the list when a resumed session repeats no options, and clears it for a new session without a choice", async () => {
    const p = profiles();
    const cat = new ModelCatalog(p, () => 1);
    await cat.note({ agentId: "x" }, [models], facts, { fresh: true });
    await cat.note({ agentId: "x" }, [], facts, { fresh: false });
    expect(cat.get({ agentId: "x" })?.models).toHaveLength(2);
    await cat.note({ agentId: "x" }, [], facts, { fresh: true });
    expect(cat.get({ agentId: "x" })?.models).toEqual([]);
  });
});

describe("handoff input", () => {
  const user = (id: string, text: string): Entry => ({ key: `user_message:${id}`, kind: "user_message", messageId: id, parts: [{ type: "text", text }], ts: 0 });
  const agent = (id: string, text: string): Entry => ({ key: `agent_message:${id}`, kind: "agent_message", messageId: id, parts: [{ type: "text", text }], ts: 0 });
  const tool: Entry = {
    key: "tool_call:t",
    kind: "tool_call",
    toolCallId: "t",
    title: "Edit",
    toolKind: "edit",
    status: "completed",
    locations: [{ path: "/w/src/app.ts" }],
    content: [{ type: "diff", changes: [], stats: { add: 3, del: 1 } }],
    canCancel: false,
    ts: 0,
  };
  const names = (id: string) => ({ a: "Alpha", b: "Beta" })[id] ?? id;

  it("attributes work to agents by the handoff entries in the thread", () => {
    const prelude = handoffPrelude({ text: "ctx", included: 0, omitted: 0, agents: [] }, { id: "h", toAgentId: "b", transcriptUri: "file:///t.md", now: 0 });
    const entries = [user("1", "Fix the build"), agent("2", "Done."), tool, prelude.entry, agent("3", "Reviewed.")];
    const h = buildHandoffInput(entries, { firstAgentId: "a", agentName: names })!;
    expect(h.agents).toEqual(["a", "b"]);
    expect(h.text).toContain("(with Alpha, Beta)");
    expect(h.text).toContain("### Alpha\nDone.\n- edit Edit src/app.ts (+3 −1) → completed");
    expect(h.text).toContain("### Beta\nReviewed.");
    expect(prelude.blocks[0]).toMatchObject({ type: "resource_link", uri: "file:///t.md" });
  });

  it("keeps the first request and the newest items within the budget", () => {
    const entries = [user("1", "The task"), ...Array.from({ length: 30 }, (_, i) => agent(`a${i}`, `step ${i} `.repeat(50)))];
    const h = buildHandoffInput(entries, { firstAgentId: "a", agentName: names, budgetBytes: 2_000 })!;
    expect(h.text).toContain("### User\nThe task");
    expect(h.text).toContain("step 29");
    expect(h.text).not.toContain("step 0 ");
    expect(h.omitted).toBeGreaterThan(0);
    expect(new TextEncoder().encode(h.text).length).toBeLessThan(2_600);
  });

  it("summarizes only what the new agent has not seen, and nothing when there is none", () => {
    const entries = [user("1", "old"), agent("2", "old reply"), user("3", "new")];
    expect(buildHandoffInput(entries, { agentName: names, since: 2 })!.text).not.toContain("old");
    expect(buildHandoffInput(entries, { agentName: names, since: 3 })).toBeNull();
    expect(buildTranscript(entries, { agentName: names })).toBe("### User\nold\n\n### Assistant\nold reply\n\n### User\nnew");
  });
});
