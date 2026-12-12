import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatNoteBatch, noteBatchBlocks } from "../../src/ide/notes";
import type { NoteBatch } from "../../src/protocol";

const note = fc
  .record({
    file: fc.constantFrom("src/a.ts", "src/b.ts", "lib/c.py"),
    start: fc.integer({ min: 1, max: 500 }),
    span: fc.integer({ min: 0, max: 20 }),
    text: fc.string({ minLength: 1, maxLength: 60 }).filter((s) => s.trim().length > 0),
    quote: fc.option(fc.string({ unit: fc.constantFrom("a", "`", "\n", " ", "}"), maxLength: 40 }), { nil: undefined }),
  })
  .map((n) => ({
    uri: `file:///ws/${n.file}`,
    range: { startLine: n.start, endLine: n.start + n.span },
    text: n.text,
    ...(n.quote ? { quote: n.quote } : {}),
  }));

const label = (uri: string) => uri.replace("file:///ws/", "");

describe("note batches", () => {
  it("serialize every note in order with its location, fenced quote and text", () => {
    fc.assert(
      fc.property(fc.array(note, { minLength: 1, maxLength: 8 }), (notes) => {
        const out = formatNoteBatch({ notes }, label);
        let at = 0;
        notes.forEach((n, i) => {
          const lines = n.range.startLine === n.range.endLine ? `${n.range.startLine}` : `${n.range.startLine}-${n.range.endLine}`;
          const head = `${i + 1}. ${label(n.uri)}:${lines}`;
          const h = out.indexOf(head, at);
          expect(h).toBeGreaterThanOrEqual(at);
          at = h + head.length;
          if (n.quote) {
            // The fence is longer than any backtick run in the quote, so the quote cannot close it early.
            const fence = /\n(`{3,})\n/.exec(out.slice(at))?.[1] ?? "";
            const runs = n.quote.match(/`+/g) ?? [];
            expect(runs.every((r) => r.length < fence.length)).toBe(true);
            const block = `\n${fence}\n${n.quote}\n${fence}\n`;
            const q = out.indexOf(block, at);
            expect(q).toBe(at);
            at = q + block.length - 1;
          }
          const body = `Note: ${n.text}`;
          const t = out.indexOf(body.split(/\r?\n/)[0], at);
          expect(t).toBeGreaterThanOrEqual(at);
          at = t;
        });
      }),
    );
  });

  it("link each file once after the text", () => {
    const batch: NoteBatch = {
      threadId: "t1",
      notes: [
        { uri: "file:///ws/src/a.ts", range: { startLine: 3, endLine: 3 }, text: "rename this" },
        { uri: "file:///ws/src/b.ts", range: { startLine: 1, endLine: 4 }, text: "split" },
        { uri: "file:///ws/src/a.ts", range: { startLine: 9, endLine: 10 }, text: "and this" },
      ],
    };
    const blocks = noteBatchBlocks(batch, label);
    expect(blocks.map((b) => b.type)).toEqual(["text", "resource_link", "resource_link"]);
    expect(blocks.slice(1)).toEqual([
      { type: "resource_link", uri: "file:///ws/src/a.ts", name: "a.ts" },
      { type: "resource_link", uri: "file:///ws/src/b.ts", name: "b.ts" },
    ]);
    expect(JSON.parse(JSON.stringify(batch))).toEqual(batch);
  });
});
