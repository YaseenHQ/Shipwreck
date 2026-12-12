// @vitest-environment happy-dom
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderMarkdownBlocks, resetMarkdownCaches, type MarkdownLinks } from "../../webview/markdown";

/* Pieces that stress block boundaries: fences opening and closing, lists,
   tables, link definitions, raw HTML, CRLF and partial syntax. */
const piece = fc.constantFrom(
  "Hello **world**",
  "\n",
  "\n\n",
  "\r\n",
  "# Title\n",
  "- item one\n- item two\n",
  "1. first\n2. second\n",
  "- [ ] task\n- [x] done\n",
  "```ts\nconst a = 1;\n",
  "```\n",
  "~~~\nraw\n~~~\n",
  "    indented code\n",
  "> quote\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n",
  "[link](https://example.com)",
  "[ref][r]\n\n[r]: https://example.com/r\n",
  "see `src/app.ts:12`",
  "<b onclick=alert(1)>bold</b>",
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "<div>\nblock html\n</div>\n",
  "<code>",
  "<kbd>",
  "<pre>",
  "<img src=https&#58;//e/x x=",
  "<a href=#raw>",
  "![pic](https://example.com/p.png)",
  "[js](javascript:alert(1))",
  "*",
  "`",
  "_",
);

const doc = fc.array(piece, { minLength: 1, maxLength: 14 }).map((p) => p.join(""));

/** Split `s` at sorted cut points. */
function chunk(s: string, cuts: number[]): string[] {
  const at = [...new Set(cuts.map((c) => c % (s.length + 1)))].sort((a, b) => a - b);
  const out: string[] = [];
  let prev = 0;
  for (const c of at) {
    out.push(s.slice(prev, c));
    prev = c;
  }
  out.push(s.slice(prev));
  return out;
}

const html = (blocks: { html: string }[]) => blocks.map((b) => b.html).join("");

/* Elements the source's raw HTML would create if it reached the DOM unescaped. */
const RAW_TAGS = new Set(["SCRIPT", "B", "IFRAME", "KBD"]);

/** What in `html` came from raw HTML or could run or load: raw tags, classless divs, handlers, script URLs, remote images. */
// Finished blocks go through DOMPurify, which happy-dom does not run faithfully; the browser does.
function unsafe(html: string): string[] {
  const t = document.createElement("template");
  t.innerHTML = html;
  const found: string[] = [];
  for (const el of t.content.querySelectorAll("*")) {
    if (RAW_TAGS.has(el.tagName) || (el.tagName === "DIV" && !el.className)) found.push(el.tagName);
    if (el.tagName === "IMG" && !/^data:/i.test(el.getAttribute("src") ?? "")) found.push("IMG");
    if (el.tagName === "A" && el.getAttribute("href") === "#raw") found.push("A");
    for (const at of el.attributes) if (/^on/i.test(at.name)) found.push(at.name);
    if (/^\s*javascript:/i.test(el.getAttribute("href") ?? "")) found.push("javascript:");
  }
  return found;
}

describe("streaming markdown", () => {
  it("renders the same final HTML for any chunking, and never emits raw HTML while streaming", () => {
    fc.assert(
      fc.property(doc, fc.array(fc.nat(), { maxLength: 12 }), fc.constantFrom<MarkdownLinks>("plain", "files"), (md, cuts, links) => {
        resetMarkdownCaches();
        const oneShot = html(renderMarkdownBlocks(md, links, { final: true }));

        resetMarkdownCaches();
        let text = "";
        for (const c of chunk(md, cuts)) {
          text += c;
          const blocks = renderMarkdownBlocks(text, links);
          const tail = blocks[blocks.length - 1];
          if (tail) expect(unsafe(tail.html)).toEqual([]);
        }
        expect(html(renderMarkdownBlocks(md, links, { final: true }))).toBe(oneShot);
      }),
      { numRuns: 300 },
    );
  });

  it("keeps an open fence as plain text without a copy button until it closes", () => {
    resetMarkdownCaches();
    const open = renderMarkdownBlocks("Intro\n\n```ts\nconst x = <T>() => 1;\n");
    const tail = open[open.length - 1];
    expect(tail.open).toEqual({ lang: "ts", code: "const x = <T>() => 1;" });
    expect(tail.html).not.toContain("codeblock-copy");
    expect(tail.html).toContain("&lt;T&gt;");

    const closed = renderMarkdownBlocks("Intro\n\n```ts\nconst x = <T>() => 1;\n```\n", "plain", { final: true });
    expect(closed[closed.length - 1].open).toBeUndefined();
    expect(closed[closed.length - 1].html).toContain("codeblock-copy");
  });
});
