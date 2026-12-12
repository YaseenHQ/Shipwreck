import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ContentBlock, DomainEvent, Entry, PlanBody, ToolContent, TxOp } from "../../src/protocol";
import { Transcript, applyTxOps, entryKey } from "../../src/engine/transcript";

const S = "s";
const text = (t: string): ContentBlock => ({ type: "text", text: t });

/* ---------- arbitraries ---------- */

const id = fc.constantFrom("1", "2", "3");
const msgKind = fc.constantFrom("user" as const, "agent" as const, "thought" as const);
const block: fc.Arbitrary<ContentBlock> = fc.oneof(
  { weight: 4, arbitrary: fc.string({ maxLength: 6 }).map(text) },
  { weight: 1, arbitrary: fc.constant<ContentBlock>({ type: "image", data: "AA==", mimeType: "image/png" }) },
);
const status = fc.constantFrom("pending", "in_progress", "completed", "failed", "cancelled", "paused") as fc.Arbitrary<
  "pending" | "in_progress" | "completed" | "failed" | "cancelled" | "paused"
>;
const maybeNull = <T>(a: fc.Arbitrary<T>) => fc.option(fc.option(a, { nil: null }), { nil: undefined });

const event: fc.Arbitrary<DomainEvent> = fc.oneof(
  fc.record({ t: fc.constant("message.chunk" as const), sessionId: fc.constant(S), kind: msgKind, messageId: id, block }),
  fc.record({
    t: fc.constant("message.upsert" as const),
    sessionId: fc.constant(S),
    kind: msgKind,
    messageId: id,
    content: maybeNull(fc.array(block, { maxLength: 2 })),
  }),
  fc.record({
    t: fc.constant("tool.upsert" as const),
    sessionId: fc.constant(S),
    toolCallId: id,
    patch: fc.record(
      { title: maybeNull(fc.string({ maxLength: 4 })), status: maybeNull(status), canCancel: maybeNull(fc.boolean()) },
      { requiredKeys: [] },
    ),
  }),
  fc.record({
    t: fc.constant("tool.content" as const),
    sessionId: fc.constant(S),
    toolCallId: id,
    item: fc.oneof(
      block.map((content) => ({ type: "content" as const, content })),
      fc.constant<ToolContent>({ type: "terminal", terminalId: "term" }),
      fc.constant<ToolContent>({
        type: "diff" as const,
        changes: [{ operation: "modify" as const, path: "/a" }],
        patch: { format: "git_patch" as const, text: "--- /a\n+++ /a\n-x\n+y\n+z" },
      }),
    ),
  }),
  fc.record({
    t: fc.constant("state" as const),
    sessionId: fc.constant(S),
    state: fc.constantFrom("idle" as const, "running" as const),
    background: fc.option(fc.array(id.map((toolCallId) => ({ type: "tool_call" as const, toolCallId })), { maxLength: 2 }), { nil: undefined }),
  }),
  fc.record({
    t: fc.constant("plan.upsert" as const),
    sessionId: fc.constant(S),
    planId: id,
    body: fc.constantFrom<PlanBody>(
      { type: "markdown", markdown: "# plan" },
      { type: "items", items: [{ content: "a", priority: "high", status: "pending" }] },
    ),
  }),
  fc.record({ t: fc.constant("plan.remove" as const), sessionId: fc.constant(S), planId: id }),
  fc.record({
    t: fc.constant("subagent" as const),
    parentSessionId: fc.constant(S),
    childSessionId: id,
    patch: fc.record({ title: maybeNull(fc.string({ maxLength: 4 })), state: maybeNull(fc.constantFrom("running" as const, "idle" as const)) }, { requiredKeys: [] }),
  }),
  fc.record({
    t: fc.constant("session.message" as const),
    sessionId: fc.constant(S),
    messageId: id,
    from: maybeNull(fc.constant("a")),
    content: maybeNull(fc.array(block, { maxLength: 2 })),
  }),
  fc.record({ t: fc.constant("session.chunk" as const), sessionId: fc.constant(S), messageId: id, block }),
  fc.record({ t: fc.constant("notice" as const), sessionId: fc.constant(S), id, level: fc.constant("info" as const), text: fc.string({ maxLength: 4 }) }),
  fc.record({
    t: fc.constant("compaction" as const),
    sessionId: fc.constant(S),
    compactionId: id,
    patch: fc.record({ status: maybeNull(fc.constantFrom("in_progress", "completed")) }, { requiredKeys: [] }),
  }),
  fc.record({ t: fc.constant("compaction.chunk" as const), sessionId: fc.constant(S), compactionId: id, block }),
  fc.record({ t: fc.constant("usage" as const), sessionId: fc.constant(S), patch: fc.constant({ used: 1 }) }),
);

/** Events, each optionally from a child session. */
const events = fc.array(fc.tuple(event, fc.option(fc.constantFrom("c1", "c2"), { nil: undefined })), { maxLength: 60 });

const run = (evs: [DomainEvent, string | undefined][]) => {
  let clock = 0;
  const tr = new Transcript({ now: () => ++clock });
  const ops: TxOp[] = [];
  for (const [e, from] of evs) ops.push(...tr.apply(e, from));
  return { tr, ops };
};

describe("transcript reducer properties", () => {
  it("never throws and keeps keys unique", () => {
    fc.assert(
      fc.property(events, (evs) => {
        const { tr } = run(evs);
        const keys = tr.entries.map((e) => e.key);
        expect(new Set(keys).size).toBe(keys.length);
      }),
    );
  });

  it("replaying the emitted ops on an empty list gives the reducer's state", () => {
    fc.assert(
      fc.property(events, (evs) => {
        const { tr, ops } = run(evs);
        expect(applyTxOps([], ops)).toEqual(tr.entries);
      }),
    );
  });

  it("never mutates an entry it already published", () => {
    fc.assert(
      fc.property(events, (evs) => {
        let clock = 0;
        const tr = new Transcript({ now: () => ++clock });
        const seen: [Entry, string][] = [];
        for (const [e, from] of evs) {
          tr.apply(e, from);
          for (const entry of tr.entries) seen.push([entry, JSON.stringify(entry)]);
        }
        for (const [entry, json] of seen) expect(JSON.stringify(entry)).toBe(json);
      }),
    );
  });

  it("restoring from stored entries continues in place: same result as one uninterrupted run", () => {
    fc.assert(
      fc.property(events, events, (a, b) => {
        const whole = run([...a, ...b]).tr.entries;
        const first = run(a).tr;
        let clock = a.length * 100;
        const resumed = new Transcript({ now: () => ++clock, entries: first.entries });
        for (const [e, from] of b) resumed.apply(e, from);
        expect(resumed.entries.map((e) => e.key)).toEqual(whole.map((e) => e.key));
      }),
    );
  });

  it("interleaved chunks of two messages stay in two entries", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.boolean(), fc.string({ minLength: 1, maxLength: 5 })), { minLength: 1, maxLength: 30 }), (chunks) => {
        const tr = new Transcript({ now: () => 0 });
        for (const [a, t] of chunks) tr.apply({ t: "message.chunk", sessionId: S, kind: "agent", messageId: a ? "A" : "B", block: text(t) });
        const textOf = (k: string) => {
          const e = tr.get(entryKey("agent_message", k));
          return e?.kind === "agent_message" ? e.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : undefined;
        };
        expect(tr.size).toBe(new Set(chunks.map(([a]) => a)).size);
        expect(textOf("A")).toBe(chunks.filter(([a]) => a).map(([, t]) => t).join("") || undefined);
        expect(textOf("B")).toBe(chunks.filter(([a]) => !a).map(([, t]) => t).join("") || undefined);
      }),
    );
  });

  it("a repeated state with the same background list changes nothing", () => {
    fc.assert(
      fc.property(events, fc.array(id, { maxLength: 3 }), (evs, bg) => {
        const { tr } = run(evs);
        const state: DomainEvent = { t: "state", sessionId: S, state: "idle", background: bg.map((toolCallId) => ({ type: "tool_call", toolCallId })) };
        tr.apply(state);
        expect(tr.apply(state)).toEqual([]);
      }),
    );
  });
});

describe("transcript reducer", () => {
  const chunk = (kind: "user" | "agent" | "thought", messageId: string, t: string): DomainEvent => ({
    t: "message.chunk",
    sessionId: S,
    kind,
    messageId,
    block: text(t),
  });

  it("keeps a thought and a message with the same id apart", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply(chunk("thought", "m", "hmm"));
    tr.apply(chunk("agent", "m", "answer"));
    expect(tr.entries.map((e) => e.kind)).toEqual(["agent_thought", "agent_message"]);
  });

  it("streams text as appends, and a message keeps its first position", () => {
    const tr = new Transcript({ now: () => 0 });
    const first = tr.apply(chunk("agent", "a", "Hel"));
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "t", patch: { title: "Read" } });
    const more = tr.apply(chunk("agent", "a", "lo"));
    expect(first[0].op).toBe("upsert");
    expect(more).toEqual([{ op: "append", key: "agent_message:a", part: 0, text: "lo" }]);
    expect(tr.entries.map((e) => e.key)).toEqual(["agent_message:a", "tool_call:t"]);
  });

  it("applies upsert semantics: omitted keeps, null clears, an array replaces", () => {
    const tr = new Transcript({ now: () => 0 });
    const parts = () => (tr.get("agent_message:a") as Extract<Entry, { kind: "agent_message" | "agent_thought" }>).parts;
    tr.apply({ t: "message.upsert", sessionId: S, kind: "agent", messageId: "a", content: [text("x")] });
    expect(tr.apply({ t: "message.upsert", sessionId: S, kind: "agent", messageId: "a" })).toEqual([]);
    expect(parts()).toEqual([text("x")]);
    tr.apply({ t: "message.upsert", sessionId: S, kind: "agent", messageId: "a", content: null });
    expect(parts()).toEqual([]);
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "t", patch: { title: "Run", rawInput: { a: 1 } } });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "t", patch: { status: "completed", rawInput: null } });
    expect(tr.get("tool_call:t")).toMatchObject({ title: "Run", status: "completed", rawInput: undefined });
  });

  it("appends tool content with a push op, never a full upsert", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "t", patch: { title: "Edit" } });
    const ops = tr.apply({ t: "tool.content", sessionId: S, toolCallId: "t", item: { type: "content", content: text("out") } });
    expect(ops).toEqual([{ op: "push", key: "tool_call:t", field: "content", item: { type: "content", part: text("out") } }]);
  });

  it("reports structured diffs for ingest and counts their lines", () => {
    const seen: string[] = [];
    const tr = new Transcript({ now: () => 0, onDiff: (d) => seen.push(`${d.key}#${d.index}`) });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "t", patch: { content: [{ type: "content", content: text("x") }] } });
    tr.apply({
      t: "tool.content",
      sessionId: S,
      toolCallId: "t",
      item: { type: "diff", changes: [{ operation: "modify", path: "/f" }], v1Text: { path: "/f", oldText: "a\nb", newText: "a\nc\nd" } },
    });
    const e = tr.get("tool_call:t");
    expect(seen).toEqual(["tool_call:t#1"]);
    expect(e?.kind === "tool_call" && e.content[1]).toMatchObject({ type: "diff", stats: { add: 2, del: 1 } });
  });

  it("keeps one roster entry per subagent, updated in place, and tags child traffic", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply({ t: "subagent", parentSessionId: S, childSessionId: "c", patch: { title: "Search", state: "running" } });
    tr.apply(chunk("agent", "1", "child says"), "c");
    tr.apply({ t: "subagent", parentSessionId: S, childSessionId: "c", patch: { state: "idle" } });
    expect(tr.entries.map((e) => e.key)).toEqual(["subagent:c", "agent_message@c:1"]);
    expect(tr.get("subagent:c")).toMatchObject({ title: "Search", state: "idle" });
    expect(tr.get("agent_message@c:1")?.sessionId).toBe("c");
  });

  it("keeps markdown plans as markdown and session messages as their own kind", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply({ t: "plan.upsert", sessionId: S, planId: "p", body: { type: "markdown", markdown: "# Steps" } });
    tr.apply({ t: "session.message", sessionId: S, messageId: "m", from: "a", to: "b", content: [text("hi")] });
    expect(tr.get("plan:p")).toMatchObject({ body: { type: "markdown", markdown: "# Steps" } });
    expect(tr.get("session_message:m")).toMatchObject({ kind: "session_message", from: "a", to: "b" });
  });

  it("collects compaction summary chunks without changing the status", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply({ t: "compaction.chunk", sessionId: S, compactionId: "c", block: text("First ") });
    tr.apply({ t: "compaction.chunk", sessionId: S, compactionId: "c", block: text("second") });
    tr.apply({ t: "compaction", sessionId: S, compactionId: "c", patch: { status: "completed" } });
    expect(tr.get("compaction:c")).toMatchObject({ status: "completed", summary: [text("First second")] });
  });

  it("does not duplicate a local prompt when the agent echoes it", () => {
    const tr = new Transcript({ now: () => 0 });
    const key = entryKey("user_message", "idem");
    tr.upsert({ key, kind: "user_message", messageId: "idem", parts: [text("hi")], ts: 0 });
    tr.expectEcho();
    expect(tr.apply(chunk("user", "agent-id", "hi plus context"))).toEqual([]);
    tr.alias("agent-id", key);
    expect(tr.settleEcho()).toEqual([]);
    expect(tr.size).toBe(1);
    // A user message that is not an echo still shows once nothing is pending.
    tr.expectEcho();
    tr.apply(chunk("user", "other", "from elsewhere"));
    expect(tr.settleEcho()).toHaveLength(1);
    expect(tr.size).toBe(2);
  });

  it("merges a replay into stored entries without duplicates", () => {
    const stored = new Transcript({ now: () => 0 });
    stored.apply(chunk("agent", "a", "reply"));
    stored.upsert({ key: "user_message:idem", kind: "user_message", messageId: "u1", parts: [text("q")], ts: 0 });
    const tr = new Transcript({ now: () => 0, entries: stored.entries });
    tr.beginReplay();
    tr.apply(chunk("user", "u1", "q"));
    tr.apply({ t: "message.upsert", sessionId: S, kind: "agent", messageId: "a", content: [text("reply")] });
    tr.apply(chunk("agent", "unknown", "older history"));
    tr.endReplay();
    expect(tr.entries.map((e) => e.key)).toEqual(["agent_message:a", "user_message:idem"]);
  });

  it("does not append a replay's chunks to entries it already holds", () => {
    const stored = new Transcript({ now: () => 0 });
    stored.apply(chunk("agent", "a1", "hello"));
    stored.apply({ t: "tool.upsert", sessionId: S, toolCallId: "t", patch: { title: "Read", content: [{ type: "content", content: text("out") }] } });
    const tr = new Transcript({ now: () => 0, entries: stored.entries });
    tr.beginReplay();
    tr.apply(chunk("agent", "a1", "hello"));
    tr.apply({ t: "tool.content", sessionId: S, toolCallId: "t", item: { type: "content", content: text("out") } });
    tr.endReplay();
    expect(tr.entries).toEqual(stored.entries);
    // Live chunks after the replay append again.
    tr.apply(chunk("agent", "a1", "!"));
    expect(tr.get("agent_message:a1")).toMatchObject({ parts: [text("hello!")] });
  });

  it("cancels unfinished foreground tools only", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "fg", patch: { status: "in_progress" } });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "bg", patch: { status: "in_progress" } });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "done", patch: { status: "completed" } });
    tr.apply({ t: "state", sessionId: S, state: "running", background: [{ type: "tool_call", toolCallId: "bg" }] });
    tr.cancelOpenTools();
    const st = (k: string) => (tr.get(`tool_call:${k}`) as Extract<Entry, { kind: "tool_call" }>).status;
    expect([st("fg"), st("bg"), st("done")]).toEqual(["cancelled", "in_progress", "completed"]);
  });

  it("keeps each session's background list apart, including after a restore", () => {
    const tr = new Transcript({ now: () => 0 });
    tr.apply({ t: "tool.upsert", sessionId: S, toolCallId: "bg", patch: { status: "in_progress" } });
    tr.apply({ t: "state", sessionId: S, state: "running", background: [{ type: "tool_call", toolCallId: "bg" }] });
    // A subagent reporting its own (empty) list leaves the parent's alone.
    tr.apply({ t: "state", sessionId: "kid", state: "running", background: [] }, "kid");
    tr.cancelOpenTools();
    expect(tr.get("tool_call:bg")).toMatchObject({ background: true, status: "in_progress" });

    const restored = new Transcript({ now: () => 0, entries: tr.entries });
    restored.apply({ t: "state", sessionId: S, state: "idle", background: [] });
    expect(restored.get("tool_call:bg")).toMatchObject({ background: false });
  });
});
