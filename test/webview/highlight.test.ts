// @vitest-environment happy-dom
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { HLJSApi, Language } from "highlight.js";
import { LANGUAGES, languageOf, withNeeds } from "../../webview/hlLanguages";
import { highlightIdle, highlightWithin } from "../../webview/highlight";
import { codeBlockHtml } from "../../webview/markdown";

const require = createRequire(`${process.cwd()}/`);
const common = require("highlight.js/lib/common") as HLJSApi;

/* Every grammar named in a `subLanguage` anywhere in a language definition. */
function embedded(lang: Language): string[] {
  const out = new Set<string>();
  const seen = new Set<unknown>();
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    const sub = (x as { subLanguage?: string | string[] }).subLanguage;
    if (sub) for (const s of ([] as string[]).concat(sub)) out.add(s);
    for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(walk);
    else walk(v);
  };
  walk(lang);
  return [...out];
}

/* A fresh core with only `name` and the grammars it embeds, as the webview loads them. */
async function coreWith(name: string): Promise<HLJSApi> {
  const core = (require("highlight.js/lib/core") as HLJSApi).newInstance();
  for (const n of withNeeds(name)) core.registerLanguage(n, (await LANGUAGES[n].load()).default);
  return core;
}

const SAMPLE = [
  `#!/usr/bin/env bash`,
  `import { x } from "./y"; // comment`,
  `const el = <div className="a">{html\`<b>\${x}</b>\`}</div>;`,
  `<script>let a = 1;</script><style>.a { color: red }</style>`,
  `def f(x): return x + 1  # py`,
  `SELECT * FROM t WHERE a = 'b';`,
  `key: value`,
  `$ ls -la`,
  `>>> print("hi")`,
  `<?php echo $a; ?>`,
  `fn main() { println!("{}", 1); }`,
  `- item **bold** \`code\``,
].join("\n");

describe("highlight.js languages on demand", () => {
  it("covers the common set with the same names and aliases", () => {
    expect(Object.keys(LANGUAGES).sort()).toEqual(common.listLanguages().sort());
    for (const name of common.listLanguages()) {
      const lang = common.getLanguage(name)!;
      expect(LANGUAGES[name].aliases ?? [], name).toEqual(lang.aliases ?? []);
      // Every alias resolves to the grammar highlight.js resolves it to.
      for (const a of [name, ...(lang.aliases ?? [])]) {
        expect(languageOf(a), a).toBe(name);
        expect(languageOf(a.toUpperCase()), a).toBe(name);
        expect(common.getLanguage(a), a).toBe(lang);
      }
    }
    expect(languageOf("nope")).toBeUndefined();
  });

  it("loads every grammar a language embeds", () => {
    for (const name of common.listLanguages()) {
      const want = embedded(common.getLanguage(name)!).filter((n) => common.getLanguage(n));
      expect([...(LANGUAGES[name].needs ?? [])].sort(), name).toEqual(want.map((n) => languageOf(n)).sort());
    }
  });

  it("highlights every language exactly as the whole common set does", async () => {
    for (const name of common.listLanguages()) {
      const core = await coreWith(name);
      for (const tag of [name, ...(LANGUAGES[name].aliases ?? [])]) {
        const want = common.highlight(SAMPLE, { language: tag, ignoreIllegals: true }).value;
        expect(core.highlight(SAMPLE, { language: tag, ignoreIllegals: true }).value, tag).toBe(want);
      }
    }
  });

  it("highlights mounted blocks once their grammar loads; unknown languages stay plain", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    root.innerHTML =
      codeBlockHtml("const a: number = 1;", "ts", true) +
      codeBlockHtml("def f(): pass", "Python", true) +
      codeBlockHtml("plain <text>", "no-such-language", true);
    highlightWithin(root);
    await highlightIdle();
    const codes = [...root.querySelectorAll("code")];
    expect(codes.some((c) => c.hasAttribute("data-hl"))).toBe(false);
    expect(codes[0].innerHTML).toBe(common.highlight("const a: number = 1;", { language: "ts", ignoreIllegals: true }).value);
    expect(codes[1].innerHTML).toBe(common.highlight("def f(): pass", { language: "Python", ignoreIllegals: true }).value);
    expect(codes[2].innerHTML).toBe("plain &lt;text&gt;");

    // A block queued later in another language waits for its own grammar.
    root.innerHTML = codeBlockHtml("a:\n  b: 1", "yml", true);
    highlightWithin(root);
    await highlightIdle();
    expect(root.querySelector("code")!.innerHTML).toBe(common.highlight("a:\n  b: 1", { language: "yml", ignoreIllegals: true }).value);
    root.remove();
  });
});
