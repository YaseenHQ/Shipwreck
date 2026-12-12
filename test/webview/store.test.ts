// @vitest-environment happy-dom
import React from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { Entry } from "../../src/protocol/domain";
import type { ChatEntry } from "../../src/types";
import { loadStore } from "./env";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (key: string, text = ""): Entry => ({
  key,
  ts: 1,
  kind: "agent_message",
  messageId: key,
  parts: [{ type: "text", text }],
});

describe("webview store", () => {
  it("applies a 10k-chunk burst with one notification per frame, re-rendering only the entry that changed", async () => {
    const { store, init } = await loadStore();
    init({}, { threadId: "t", rev: 1, entries: [msg("a", "first"), msg("b")], hasMore: false });

    const renders: Record<string, number> = { a: 0, b: 0, list: 0 };
    function Row({ k }: { k: string }) {
      const e = store.useEntry("t", k);
      renders[k]++;
      return React.createElement("p", null, e?.kind === "agent_message" && e.parts[0].type === "text" ? e.parts[0].text : "");
    }
    function List() {
      const { keys } = store.useEntryKeys();
      renders.list++;
      return React.createElement("div", null, ...keys.map((k) => React.createElement(Row, { key: k, k })));
    }
    const root = createRoot(document.createElement("div"));
    React.act(() => root.render(React.createElement(List)));
    const before = { ...renders };

    let frames = 0;
    store.subscribe(() => frames++);
    const chunks: string[] = [];
    for (let i = 0; i < 10_000; i++) {
      const text = `w${i} `;
      chunks.push(text);
      store.handleHostMessage({ type: "tx.ops", threadId: "t", rev: 2 + i, ops: [{ op: "append", key: "b", part: 0, text }] });
    }
    expect(frames).toBe(0);
    React.act(() => store.flush());

    expect(frames).toBe(1);
    expect(renders.b - before.b).toBe(1);
    expect(renders.a).toBe(before.a);
    expect(renders.list).toBe(before.list);
    const b = store.getState().entries[1];
    expect(b.kind === "agent_message" && b.parts[0]).toEqual({ type: "text", text: chunks.join("") });
    root.unmount();
  });

  it("asks for a resync on a rev gap and ignores ops until the thread is reset", async () => {
    const { store, posted, init } = await loadStore();
    init({}, { threadId: "t", rev: 2, entries: [msg("a", "x")], hasMore: false });

    store.handleHostMessage({ type: "tx.ops", threadId: "t", rev: 4, ops: [{ op: "append", key: "a", part: 0, text: "lost" }] });
    expect(posted.filter((m) => m.type === "tx.resync")).toEqual([{ type: "tx.resync", threadId: "t", fromRev: 2 }]);

    store.handleHostMessage({ type: "tx.ops", threadId: "t", rev: 5, ops: [{ op: "append", key: "a", part: 0, text: "also lost" }] });
    expect(store.getState().entries).toEqual([msg("a", "x")]);

    store.handleHostMessage({ type: "tx.reset", threadId: "t", rev: 5, entries: [msg("a", "x and more")], hasMore: false });
    store.handleHostMessage({ type: "tx.ops", threadId: "t", rev: 6, ops: [{ op: "append", key: "a", part: 0, text: "!" }] });
    expect(store.getState().entries).toEqual([msg("a", "x and more!")]);
    // Duplicate or old batches are dropped.
    store.handleHostMessage({ type: "tx.ops", threadId: "t", rev: 6, ops: [{ op: "append", key: "a", part: 0, text: "!" }] });
    expect(store.getState().entries).toEqual([msg("a", "x and more!")]);
  });

  it("translates 0.1.x host messages into the same transcript", async () => {
    const { store } = await loadStore();
    const agent: ChatEntry = { id: "m1", kind: "agent", ts: 5, parts: [{ type: "text", text: "Hel" }], streaming: true };
    const perm: ChatEntry = {
      id: "p1",
      kind: "permission",
      ts: 6,
      requestKey: "rk",
      toolCall: { toolCallId: "tc", title: "Edit a.ts", kind: "edit" },
      options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
      state: "pending",
    };
    store.handleHostMessage({ type: "entriesReplace", sessionId: "s", entries: [agent] });
    store.handleHostMessage({ type: "entryAppend", sessionId: "s", entryId: "m1", partIndex: 0, text: "lo" });
    store.handleHostMessage({ type: "entryUpsert", sessionId: "s", entry: perm });
    store.flush();

    const [m, p] = store.getState().entries;
    expect(m).toMatchObject({ key: "m1", kind: "agent_message", parts: [{ type: "text", text: "Hello" }], streaming: true });
    expect(p).toMatchObject({ key: "p1", kind: "permission", requestId: "rk", title: "Edit a.ts", outcome: undefined });
    expect(store.getState().announcement?.text).toBe("Permission required: Edit a.ts");

    // A prompt ack settles the request it names, once.
    const acks: boolean[] = [];
    store.onPromptAck("r1", (ok) => acks.push(ok));
    store.handleHostMessage({ type: "promptRejected", requestId: "r1", reason: "no" });
    store.handleHostMessage({ type: "promptAccepted", requestId: "r1" });
    expect(acks).toEqual([false]);
  });
});
