/*
 * The languages highlight.js ships in its "common" set, each loaded on its
 * own when a code block first asks for it, instead of all of them at once.
 *
 * `aliases` mirrors each grammar's own aliases, so a fence tag resolves
 * exactly as it does with the whole set registered. `needs` lists the
 * grammars a language embeds (`subLanguage`): they are registered with it so
 * the embedded parts highlight as before. A test checks both against the
 * grammars themselves.
 */

import type { LanguageFn } from "highlight.js";

type Loader = () => Promise<{ default: LanguageFn }>;

export interface LanguageInfo {
  load: Loader;
  aliases?: string[];
  needs?: string[];
}

export const LANGUAGES: Record<string, LanguageInfo> = {
  bash: { load: () => import("highlight.js/lib/languages/bash"), aliases: ["sh", "zsh"] },
  c: { load: () => import("highlight.js/lib/languages/c"), aliases: ["h"] },
  cpp: { load: () => import("highlight.js/lib/languages/cpp"), aliases: ["cc", "c++", "h++", "hpp", "hh", "hxx", "cxx"] },
  csharp: { load: () => import("highlight.js/lib/languages/csharp"), aliases: ["cs", "c#"] },
  css: { load: () => import("highlight.js/lib/languages/css") },
  diff: { load: () => import("highlight.js/lib/languages/diff"), aliases: ["patch"] },
  go: { load: () => import("highlight.js/lib/languages/go"), aliases: ["golang"] },
  graphql: { load: () => import("highlight.js/lib/languages/graphql"), aliases: ["gql"] },
  ini: { load: () => import("highlight.js/lib/languages/ini"), aliases: ["toml"] },
  java: { load: () => import("highlight.js/lib/languages/java"), aliases: ["jsp"] },
  javascript: {
    load: () => import("highlight.js/lib/languages/javascript"),
    aliases: ["js", "jsx", "mjs", "cjs"],
    needs: ["xml", "css", "graphql"],
  },
  json: { load: () => import("highlight.js/lib/languages/json"), aliases: ["jsonc", "json5"] },
  kotlin: { load: () => import("highlight.js/lib/languages/kotlin"), aliases: ["kt", "kts", "ktm", "ktx"] },
  less: { load: () => import("highlight.js/lib/languages/less") },
  lua: { load: () => import("highlight.js/lib/languages/lua"), aliases: ["pluto"] },
  makefile: { load: () => import("highlight.js/lib/languages/makefile"), aliases: ["mk", "mak", "make"] },
  markdown: { load: () => import("highlight.js/lib/languages/markdown"), aliases: ["md", "mkdown", "mkd"], needs: ["xml"] },
  objectivec: {
    load: () => import("highlight.js/lib/languages/objectivec"),
    aliases: ["mm", "objc", "obj-c", "obj-c++", "objective-c++"],
  },
  perl: { load: () => import("highlight.js/lib/languages/perl"), aliases: ["pl", "pm"] },
  php: { load: () => import("highlight.js/lib/languages/php") },
  "php-template": { load: () => import("highlight.js/lib/languages/php-template"), needs: ["xml", "php"] },
  plaintext: { load: () => import("highlight.js/lib/languages/plaintext"), aliases: ["text", "txt"] },
  python: { load: () => import("highlight.js/lib/languages/python"), aliases: ["py", "gyp", "ipython"] },
  "python-repl": { load: () => import("highlight.js/lib/languages/python-repl"), aliases: ["pycon"], needs: ["python"] },
  r: { load: () => import("highlight.js/lib/languages/r") },
  ruby: { load: () => import("highlight.js/lib/languages/ruby"), aliases: ["rb", "gemspec", "podspec", "thor", "irb"] },
  rust: { load: () => import("highlight.js/lib/languages/rust"), aliases: ["rs"] },
  scss: { load: () => import("highlight.js/lib/languages/scss") },
  shell: { load: () => import("highlight.js/lib/languages/shell"), aliases: ["console", "shellsession"], needs: ["bash"] },
  sql: { load: () => import("highlight.js/lib/languages/sql") },
  swift: { load: () => import("highlight.js/lib/languages/swift") },
  typescript: {
    load: () => import("highlight.js/lib/languages/typescript"),
    aliases: ["ts", "tsx", "mts", "cts"],
    needs: ["xml", "css", "graphql"],
  },
  vbnet: { load: () => import("highlight.js/lib/languages/vbnet"), aliases: ["vb"] },
  wasm: { load: () => import("highlight.js/lib/languages/wasm") },
  xml: {
    load: () => import("highlight.js/lib/languages/xml"),
    aliases: ["html", "xhtml", "rss", "atom", "xjb", "xsd", "xsl", "plist", "wsf", "svg"],
    needs: ["css", "javascript"],
  },
  yaml: { load: () => import("highlight.js/lib/languages/yaml"), aliases: ["yml"], needs: ["ruby"] },
};

const BY_ALIAS = new Map<string, string>();
for (const [name, info] of Object.entries(LANGUAGES)) {
  BY_ALIAS.set(name, name);
  for (const a of info.aliases ?? []) BY_ALIAS.set(a, name);
}

/** The grammar a fence tag names (case-insensitive, as highlight.js resolves it), or undefined. */
export function languageOf(tag: string): string | undefined {
  return BY_ALIAS.get(tag.toLowerCase());
}

/** `name` and every grammar it embeds, transitively. */
export function withNeeds(name: string): string[] {
  const out: string[] = [];
  const visit = (n: string) => {
    if (out.includes(n) || !LANGUAGES[n]) return;
    out.push(n);
    for (const d of LANGUAGES[n].needs ?? []) visit(d);
  };
  visit(name);
  return out;
}
