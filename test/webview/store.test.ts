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
});
