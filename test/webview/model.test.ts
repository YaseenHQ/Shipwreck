import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { diffHunks, diffStats } from "../../src/diffstats";
import { lineDiffStats } from "../../webview/model";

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
