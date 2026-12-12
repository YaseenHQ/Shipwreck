import { describe, expect, it } from "vitest";
import { parseFileRef } from "../../src/fileRefs";

describe("file references in chat text", () => {
  it("reads line and column suffixes", () => {
    expect(parseFileRef("src/a.ts:12:3")).toMatchObject({ path: "src/a.ts", line: 12, column: 3 });
    expect(parseFileRef("src/a.ts:12")).toMatchObject({ path: "src/a.ts", line: 12 });
    expect(parseFileRef("src/a.ts#L7")).toMatchObject({ path: "src/a.ts", line: 7 });
    expect(parseFileRef("src/a.ts#L7-L9")).toMatchObject({ path: "src/a.ts", line: 7 });
  });

  it("does not mistake a drive letter for a line", () => {
    expect(parseFileRef("C:\\x\\a.ts")).toEqual({ path: "C:\\x\\a.ts" });
    expect(parseFileRef("C:\\x\\a.ts:5")).toMatchObject({ path: "C:\\x\\a.ts", line: 5 });
  });

  it("decodes file URLs and percent escapes", () => {
    const fu = parseFileRef("file:///C:/x/a%20b.ts#L3C2");
    expect(fu).toMatchObject({ line: 3, column: 2 });
    expect(fu.path).toMatch(/a b\.ts$/);
    expect(parseFileRef("a%20b.md")).toEqual({ path: "a b.md" });
  });
});
