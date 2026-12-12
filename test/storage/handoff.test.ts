import { describe, expect, it } from "vitest";
import type { Entry } from "../../src/protocol";
import { buildHandoff, buildHandoffFromEntries, buildTranscript } from "../../src/threads/handoff";
import type { ChatEntry } from "../../src/types";

const agentName = (id: string) => ({ a1: "Echo A", a2: "Echo B" })[id] ?? id;
let n = 0;
const user = (text: string): ChatEntry => ({ id: `u${n++}`, kind: "user", ts: 1, parts: [{ type: "text", text }] });
const agent = (text: string, agentId = "a1"): ChatEntry => ({ id: `a${n++}`, kind: "agent", ts: 1, parts: [{ type: "text", text }], agentId });
const opts = (budgetBytes: number) => ({ budgetBytes, agentName, currentAgentId: "a2" });
const markers = (text: string) => [...text.matchAll(/\[… (\d+) earlier items? omitted — the full transcript is attached\]/g)].map((m) => Number(m[1]));

describe("handoff", () => {
  it("keeps the first request and everything in order under budget", () => {
    const base = [user("FIRST: plan a cache"), agent("answer one"), user("middle question"), agent("answer two"), user("last request")];
    const r = buildHandoff(base, opts(64_000))!;
    expect(r.text.indexOf("FIRST")).toBeLessThan(r.text.indexOf("answer one"));
    expect(r.text.indexOf("answer one")).toBeLessThan(r.text.indexOf("last request"));
    expect(r).toMatchObject({ included: 5, omitted: 0, agents: ["a1"] });
    expect(markers(r.text)).toEqual([]);
    expect(buildTranscript(base, agentName)).toContain("### Echo A");
  });

  it("marks every gap with its own count, and the counts add up", () => {
    const items: ChatEntry[] = [user("FIRST")];
    // Alternating big and small items: the budget keeps small ones and leaves holes.
    for (let i = 0; i < 8; i++) items.push(i % 2 ? agent(`small ${i}`) : agent(`big ${i} ${"y".repeat(400)}`));
    const r = buildHandoff(items, opts(220))!;
    const gaps = markers(r.text);
    expect(gaps.length).toBeGreaterThan(1);
    expect(gaps.reduce((a, b) => a + b, 0)).toBe(r.omitted);
    expect(r.included + r.omitted).toBe(9);
    expect(new TextEncoder().encode(r.text.slice(r.text.indexOf("###"))).length).toBeLessThan(220 + 400);
  });

  it("truncates an oversize newest item to half the budget, on a character boundary", () => {
    const r = buildHandoff([user("start"), agent("z".repeat(5000) + "😀".repeat(3000))], opts(1000))!;
    expect(r.text).toContain("[truncated — see transcript]");
    expect(r.text).not.toContain("z".repeat(600));
    expect(r.text).not.toContain("\uFFFD");
  });

  it("skips thoughts, markers, handoffs and permissions; formats tools and plans", () => {
    const entries: ChatEntry[] = [
      user("do it"),
      { id: "th", kind: "thought", ts: 1, parts: [{ type: "text", text: "SECRET THOUGHT" }] },
      { id: "m", kind: "marker", ts: 1, text: "MARKER" },
      {
        id: "t1",
        kind: "tool",
        ts: 1,
        agentId: "a1",
        tool: {
          toolCallId: "c1",
          kind: "edit",
          title: "Update file",
          status: "completed",
          locations: [{ path: "D:\\acp client\\src\\registry.ts" }],
          content: [{ type: "diff", path: "x", oldText: "a\nb\nc", newText: "a\nB\nc" }],
        },
      },
      { id: "p1", kind: "plan", ts: 1, agentId: "a1", entries: [{ content: "step one", status: "completed" }] },
    ];
    const r = buildHandoff(entries, opts(64_000))!;
    expect(r.text).not.toContain("SECRET THOUGHT");
    expect(r.text).not.toContain("MARKER");
    expect(r.text).toMatch(/- edit Update file src\/registry\.ts \(\+1 −1\) → completed/);
    expect(r.text).toContain("- [completed] step one");
    expect(buildHandoff([{ id: "1", kind: "marker", ts: 1, text: "x" }], opts(100))).toBeNull();
  });

  it("builds the same handoff from 0.2.0 entries with their stored diff stats", () => {
    const entries: Entry[] = [
      { key: "user_message:1", kind: "user_message", messageId: "1", ts: 1, parts: [{ type: "text", text: "do it" }] },
      { key: "agent_message:2", kind: "agent_message", messageId: "2", ts: 2, parts: [{ type: "text", text: "on it" }] },
      {
        key: "tool_call:c1",
        ts: 3,
        kind: "tool_call",
        toolCallId: "c1",
        title: "Update file",
        toolKind: "edit",
        status: "completed",
        locations: [{ path: "/w/src/registry.ts" }],
        content: [{ type: "diff", changes: [{ operation: "modify", path: "/w/src/registry.ts" }], stats: { add: 4, del: 2 } }],
        canCancel: false,
      },
    ];
    const r = buildHandoffFromEntries(entries, { ...opts(64_000), agentOf: () => "a1" })!;
    expect(r.text).toContain("### Echo A\non it\n- edit Update file src/registry.ts (+4 −2) → completed");
    expect(r.agents).toEqual(["a1"]);
  });
});
