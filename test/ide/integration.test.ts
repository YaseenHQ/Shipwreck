import { describe, expect, it } from "vitest";
import { todoCommentLines } from "../../src/editorIntegration";

describe("TODO CodeLens", () => {
  it("marks TODO and FIXME only inside comments", () => {
    const src = [
      "// TODO: handle errors", //            0 yes
      "const todo = 'TODO later';", //         1 string, no
      "x = 1 # FIXME python", //               2 yes
      " * TODO in a block comment", //         3 yes
      'log("see // TODO in a string");', //    4 string, no
      "TODOS are words too", //                5 no marker, no
      "  -- TODO sql", //                      6 yes
      "callTODO(); // later", //               7 no word boundary
    ].join("\n");
    expect(todoCommentLines(src).map((t) => t.line)).toEqual([0, 2, 3, 6]);
    expect(todoCommentLines(src)[0]).toEqual({ line: 0, character: 3, text: "// TODO: handle errors" });
  });
});
