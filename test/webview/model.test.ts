import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { diffHunks, diffStats } from "../../src/diffstats";
import type { ChatEntry } from "../../src/types";
import { legacyEntry, lineDiffStats, localBlob } from "../../webview/model";

describe("legacy diff stats", () => {
  it("count the same added and removed lines as the diff library", () => {
    const line = fc.constantFrom("a", "b", "c", "", "a b", "}");
    const text = fc.array(fc.tuple(line, fc.boolean()), { maxLength: 30 }).map((ls) => ls.map(([l, nl]) => (nl ? `${l}\n` : l)).join(""));
    fc.assert(
      fc.property(text, text, (oldText, newText) => {
        expect(lineDiffStats(oldText, newText)).toEqual(diffStats(diffHunks(oldText, newText)));
      }),
      { numRuns: 500 },
    );
  });
});

describe("legacy diffs", () => {
  const tool = (path: string, oldText: string, newText: string): ChatEntry => ({
    id: `e-${path}`,
    ts: 1,
    kind: "tool",
    tool: { toolCallId: `t-${path}`, title: "Edit", kind: "edit", status: "completed", content: [{ type: "diff", path, oldText, newText }] },
  });
  const refOf = (e: ChatEntry) => {
    const v = legacyEntry(e);
    if (v.kind !== "tool_call" || v.content[0].type !== "diff") throw new Error("not a diff");
    return v.content[0].patchRef!;
  };

  it("keep one copy per diff across upserts, each a fresh structured clone", () => {
    const e = tool("a.ts", "old\n", "new\n");
    const first = refOf(structuredClone(e));
    expect(refOf(structuredClone(e))).toBe(first);
    expect(localBlob(first)).toEqual({ kind: "texts", path: "a.ts", oldText: "old\n", newText: "new\n" });
    expect(refOf(tool("a.ts", "old\n", "newer\n")).id).not.toBe(first.id);
  });

  it("bound what they keep by size, dropping the least recently used", () => {
    const big = (i: number) => `${i}\n`.padEnd(1_000_000, "x");
    const first = refOf(tool("f0", "", big(0)));
    let last = first;
    for (let i = 1; i < 40; i++) last = refOf(tool(`f${i}`, "", big(i)));
    expect(localBlob(first)).toBeUndefined();
    expect(localBlob(last)).toBeDefined();
  });
});
