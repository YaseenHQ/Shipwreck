import { Lexer, Marked, type RendererObject, type Token, type Tokens, type TokensList } from "marked";
import DOMPurify from "dompurify";

/*
 * Streaming Markdown.
 *
 * A message is rendered as top-level blocks. While it streams, only the
 * last two blocks are lexed again on each chunk (the last one can merge with
 * the one before it: lists, setext headings, tables), with any blocks that
 * run into them without a blank line, and only the last one
 * is rendered again. Blocks before it are final: they are rendered once,
 * sanitized once and cached by source. Code blocks are escape-only markup
 * and skip the sanitizer.
 *
 * The last block of a streaming message (the "tail") is rendered by an
 * escape-only renderer instead of being sanitized on every chunk: raw HTML
 * is escaped, links pass an allow-list, images become links or alt text and
 * task checkboxes are dropped (as the sanitizer drops <input>). Everything
 * else marked emits is escaped text inside a fixed set of tags. When the
 * message is final the tail goes through the sanitizer like every other block.
 *
 * Code is never highlighted here. Closed fences carry `data-hl` and are
 * highlighted after mount, off the streaming path (see highlight.ts). An
 * open fence has no Copy button and is returned as `open` so the view can
 * append text nodes instead of replacing the block.
 */

export type MarkdownLinks = "plain" | "files";

export interface MdBlock {
  /** Block HTML: sanitized for final blocks, escape-only for a streaming tail. */
  html: string;
  /** Set for a code fence that is still open in a streaming message. */
  open?: { lang: string; code: string };
}

export interface RenderOptions {
  /** The text is complete: render the last block like every other block. */
  final?: boolean;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* ---------------- paths ---------------- */

const SOURCE_EXT = new Set(
  (
    "ts tsx mts cts js jsx mjs cjs json jsonc json5 md mdx css scss sass less html htm vue svelte astro " +
    "py pyi rs go java kt kts scala swift c h cc cpp cxx hpp hh m mm cs fs vb rb php pl lua dart ex exs erl " +
    "zig nim r jl sh bash zsh fish ps1 psm1 bat cmd yml yaml toml ini cfg conf xml svg txt lock sql graphql gql " +
    "proto tf hcl gradle ipynb csv tsv log env"
  ).split(" "),
);

/* Library names that read like file names but are not paths. */
const LIBRARY_NAME = /^(node|next|nuxt|vue|react|three|d3|express|deno|chart|socket\.io|ember|backbone)\.js$/i;

const PATH_LIKE = /^((?:[A-Za-z]:)?[\w.\-@+~\\/]+?\.([A-Za-z0-9]{1,8}))(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/;

/** Whether an inline code span reads as a file path (optionally with :line[:col] or #Lline). */
export function isFilePath(s: string): boolean {
  if (s.length === 0 || s.length >= 200 || /\s/.test(s)) return false;
  const m = PATH_LIKE.exec(s);
  if (!m) return false;
  const [, path, ext] = m;
  if (!/[A-Za-z]/.test(ext)) return false;
  const base = path.split(/[\\/]/).pop() ?? "";
  const stem = base.slice(0, base.length - ext.length - 1);
  if (!stem || stem.endsWith(".")) return false;
  if (/[\\/]/.test(path)) return true;
  return SOURCE_EXT.has(ext.toLowerCase()) && !LIBRARY_NAME.test(base);
}

/** The local path a markdown link points at, or undefined for web and other-scheme links. */
export function linkPath(href: string): string | undefined {
  const h = href.trim();
  if (!h || h.startsWith("#")) return undefined;
  let p: string;
  if (/^file:/i.test(h)) {
    p = h.replace(/^file:(\/\/)?/i, "");
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  } else if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(h)) {
    // http(s), mailto and any other scheme; a single letter is a drive.
    return undefined;
  } else {
    p = h;
  }
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/* ---------------- code ---------------- */

function langOf(lang: string | undefined): string {
  return escapeHtml((lang ?? "").trim().split(/\s+/)[0] ?? "");
}

const COPY =
  '<span class="codeblock-copy" role="button" tabindex="0" title="Copy code" aria-label="Copy code">Copy</span>';

/** Code block markup; `closed` adds Copy and marks the code for deferred highlighting. */
export function codeBlockHtml(text: string, lang: string | undefined, closed: boolean): string {
  const l = langOf(lang);
  const hl = closed && l ? ` data-hl="${l}"` : "";
  return (
    `<div class="codeblock${closed ? "" : " open"}"><div class="codeblock-head"><span class="codeblock-lang">${l || "text"}</span>` +
    `${closed ? COPY : ""}</div><pre><code class="hljs language-${l}"${hl}>${escapeHtml(text)}</code></pre></div>`
  );
}

/** Whether a fenced code token's source has its closing fence. Indented code is always closed. */
export function fenceClosed(raw: string): boolean {
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
  if (!open) return true;
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 10) end--;
  const cut = raw.lastIndexOf("\n", end - 1);
  if (cut < 0) return false;
  const last = raw.slice(cut + 1, end);
  const close = (open[1][0] === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/).exec(last);
  return !!close && close[1].length >= open[1].length;
}

/* ---------------- renderers ---------------- */

const OPTIONS = { breaks: true, gfm: true } as const;

/* Every block outside a streaming tail is complete, so its code is closed. */
const finalCode: RendererObject = {
  code({ text, lang }) {
    return codeBlockHtml(text, lang, true);
  },
};

const fileLinks: RendererObject = {
  codespan({ text }) {
    if (!isFilePath(text)) return false;
    const t = escapeHtml(text);
    return `<code class="file-link" data-path="${t}" role="link" tabindex="0" title="Open ${t}">${t}</code>`;
  },
  link({ href, title, tokens }) {
    const p = linkPath(href);
    if (p === undefined) return false;
    const inner = this.parser.parseInline(tokens);
    return `<a href="#" class="file-link" data-path="${escapeHtml(p)}" title="${escapeHtml(title || p)}">${inner}</a>`;
  },
};

const SAFE_HREF = /^(?:https?:|mailto:|#)/i;
const DATA_IMAGE = /^data:image\/(?:png|gif|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i;

/** Escape-only overrides for the streaming tail: nothing here can emit markup from the source. */
function tailOverrides(files: boolean): RendererObject {
  return {
    code({ text, lang, raw }) {
      return codeBlockHtml(text, lang, fenceClosed(raw));
    },
    html({ text, block }: Tokens.HTML | Tokens.Tag) {
      const t = escapeHtml(text);
      return block ? `<p>${t}</p>\n` : t;
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const p = linkPath(href);
      if (p !== undefined) {
        if (!files) return inner;
        return `<a href="#" class="file-link" data-path="${escapeHtml(p)}" title="${escapeHtml(title || p)}">${inner}</a>`;
      }
      const h = href.trim();
      if (!SAFE_HREF.test(h)) return inner;
      return `<a href="${escapeHtml(h)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${inner}</a>`;
    },
    image({ href, text }) {
      const h = href.trim();
      if (/^https?:/i.test(h)) return `<a href="${escapeHtml(h)}">${escapeHtml(text || h)}</a>`;
      if (DATA_IMAGE.test(h)) return `<img src="${escapeHtml(h)}" alt="${escapeHtml(text)}">`;
      return escapeHtml(text);
    },
    checkbox() {
      return "";
    },
  };
}

function marked(...renderers: RendererObject[]): Marked {
  const m = new Marked(OPTIONS);
  for (const renderer of renderers) m.use({ renderer });
  return m;
}

const finals = { plain: marked(finalCode), files: marked(finalCode, fileLinks) };
const tails = { plain: marked(tailOverrides(false)), files: marked(fileLinks, tailOverrides(true)) };

/* ---------------- sanitizer ---------------- */

const purifier = DOMPurify();

function remoteImages(node: Node): void {
  if (node.nodeName !== "IMG") return;
  const img = node as Element;
  const src = img.getAttribute("src") ?? "";
  img.removeAttribute("srcset");
  // Only inline data images load; remote ones become links, anything else its alt text (as while streaming).
  if (/^data:image\/[\w.+-]+;base64,/i.test(src)) return;
  const alt = img.getAttribute("alt") ?? "";
  if (/^https?:/i.test(src)) {
    const link = img.ownerDocument.createElement("a");
    link.setAttribute("href", src);
    link.textContent = alt || src;
    img.replaceWith(link);
  } else {
    img.replaceWith(img.ownerDocument.createTextNode(alt));
  }
}

purifier.addHook("afterSanitizeAttributes", remoteImages);

function sanitize(html: string): string {
  return purifier.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["tabindex"],
    FORBID_TAGS: ["style", "form", "input", "button", "iframe", "object", "embed"],
  });
}

/* ---------------- caches ---------------- */

/* Insertion-ordered Map as an LRU bounded by total characters. */
class SizedLru<V> {
  private map = new Map<string, { v: V; size: number }>();
  private total = 0;
  constructor(private readonly maxChars: number) {}
  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.v;
  }
  set(key: string, v: V, size: number): void {
    const old = this.map.get(key);
    if (old) {
      this.total -= old.size;
      this.map.delete(key);
    }
    this.map.set(key, { v, size: size + key.length });
    this.total += size + key.length;
    while (this.total > this.maxChars && this.map.size > 1) {
      const [k, e] = this.map.entries().next().value as [string, { size: number }];
      this.map.delete(k);
      this.total -= e.size;
    }
  }
  /** Characters held (keys + values), for retention checks. */
  get chars(): number {
    return this.total;
  }
}

/* Final block HTML by renderer + source. 192K characters (~384 KB as UTF-16). */
const blockCache = new SizedLru<string>(192_000);
/* Whole finished messages, so a row that scrolls back into view does not lex again. */
const docCache = new SizedLru<MdBlock[]>(96_000);

type Links = TokensList["links"];

interface Block {
  /** Offset of the block's source in the message; -1 when unknown. */
  start: number;
  tok: Token;
  /** Final HTML, once rendered. */
  html?: string;
  /**
   * Set while the block is an open code fence that `extendOpenFence` can
   * grow: the text after the last newline, and whether the body ends with one.
   */
  fence?: { line: string; bodyEndsNl: boolean };
}

/** Lexing state of one streaming message. */
interface Stream {
  links: MarkdownLinks;
  /** The text as given. */
  input: string;
  /** `input` with CRLF and CR normalized, as marked sees it. */
  src: string;
  blocks: Block[];
  defs: Links;
  out: MdBlock[];
}

/* Most recently used first. A few at once: interleaved messages stream concurrently. */
const streams: Stream[] = [];
const MAX_STREAMS = 4;
/* marked mutates task-list items while rendering them, and a token may be rendered more than once (tail, then final). */
const TASK = /\[[ xX]\]/;

/** Characters retained by the renderer's caches; the bench and tests bound it. */
export function retainedChars(): number {
  let n = blockCache.chars + docCache.chars;
  for (const s of streams) {
    n += s.src.length + (s.input === s.src ? 0 : s.input.length);
    for (const b of s.out) n += b.html.length;
  }
  return n;
}

/** Drops every cache (tests). */
export function resetMarkdownCaches(): void {
  streams.length = 0;
  for (const c of [blockCache, docCache]) {
    (c as unknown as { map: Map<string, unknown> }).map.clear();
    (c as unknown as { total: number }).total = 0;
  }
}

/* ---------------- lexing ---------------- */

/** Lexes `src` from `start` with the definitions seen so far. Returns null when offsets cannot be tracked. */
function lexFrom(src: string, start: number, defs: Links): { blocks: Block[]; defs: Links } | null {
  const lexer = new Lexer({ ...OPTIONS });
  const known = Object.assign(Object.create(null) as Links, defs);
  lexer.tokens.links = known;
  const tokens = lexer.lex(start ? src.slice(start) : src);
  const blocks: Block[] = [];
  let pos = start;
  for (const tok of tokens) {
    if (!src.startsWith(tok.raw, pos)) {
      // A list that ends the text in one space gets a newline in its raw instead; it still ends the text.
      if (tok === tokens[tokens.length - 1] && src.slice(pos).trimEnd() === tok.raw.trimEnd()) {
        blocks.push({ start: pos, tok });
        pos = src.length;
        break;
      }
      // Definitions are consumed without a token; then offsets are unknown.
      return null;
    }
    blocks.push({ start: pos, tok });
    pos += tok.raw.length;
  }
  if (pos !== src.length) return null;
  const last = blocks[blocks.length - 1];
  if (last) last.fence = openFenceOf(last.tok);
  return { blocks, defs: tokens.links };
}

function defCount(d: Links): number {
  let n = 0;
  for (const _ in d) n++;
  return n;
}

/**
 * Lexes all of `src` again, or extends the stream from its second-to-last
 * block and any blocks that run straight into it. Without a blank line
 * between them marked can split text into blocks that rejoin as more comes
 * ("p\n2. x\n-" is a paragraph and two lists until "- y" follows).
 */
function relex(s: Stream | undefined, src: string): { blocks: Block[]; defs: Links } {
  if (s) {
    let k = s.blocks.length;
    let seen = 0;
    while (k > 0 && seen < 2) {
      k--;
      if (s.blocks[k].tok.type !== "space") seen++;
    }
    while (k > 0 && s.blocks[k - 1].tok.type !== "space") k--;
    const start = s.blocks[k]?.start ?? 0;
    // After a plain lex offsets are unknown (-1): only a full lex can follow.
    const tail = start < 0 ? null : lexFrom(src, start, s.defs);
    // A new reference definition can change blocks before it: lex everything.
    if (tail && defCount(tail.defs) === defCount(s.defs)) {
      return { blocks: s.blocks.slice(0, k).concat(tail.blocks), defs: s.defs };
    }
  }
  const full = lexFrom(src, 0, Object.create(null) as Links);
  if (full) return full;
  // Offsets unknown (definitions); a plain lex is still correct, just not incremental.
  const lexer = new Lexer({ ...OPTIONS });
  const tokens = lexer.lex(src);
  return { blocks: tokens.map((tok) => ({ start: -1, tok })), defs: tokens.links };
}

/* ---------------- rendering ---------------- */

/*
 * After a raw <code>, <kbd>, <pre> or <script> tag marked's lexer flags the
 * following inline text `escaped` without escaping it, and its text renderer
 * then emits it as is: in the tail, which is not sanitized, a partial tag
 * would reach the DOM. The flag also depends on what was lexed in the same
 * call, so an incremental lex and a full one would disagree. Blocks render
 * from a copy with the flag cleared. (The parser's own `escaped` wrappers,
 * made while rendering, hold rendered HTML and are left alone.)
 */
function escapedText(tok: Token): boolean {
  let found = false;
  // No extensions: the callbacks run synchronously and return nothing to await.
  void tails.plain.walkTokens([tok], (t) => {
    if (t.type === "text" && (t as Tokens.Text).escaped) found = true;
  });
  return found;
}

function renderWith(m: Marked, tok: Token, defs: Links): string {
  const raw = escapedText(tok);
  const own = raw || TASK.test(tok.raw) ? (structuredClone(tok) as Token) : tok;
  if (raw) {
    void tails.plain.walkTokens([own], (t) => {
      if (t.type === "text") (t as Tokens.Text).escaped = false;
    });
  }
  const list = Object.assign([own], { links: defs }) as TokensList;
  return m.parser(list) as string;
}

/* A block renders differently once a reference definition it uses appears: definitions are part of the key. */
const defsKeys = new WeakMap<Links, string>();

function defsKey(defs: Links): string {
  let k = defsKeys.get(defs);
  if (k === undefined) {
    k = "";
    for (const name in defs) k += `${name}\u0001${defs[name].href}\u0001${defs[name].title ?? ""}\u0002`;
    defsKeys.set(defs, k);
  }
  return k;
}

/*
 * A closed top-level code block. Its markup is escape-only (fixed tags, escaped text and language),
 * so it skips the sanitizer, and it is keyed by language and text, so the fence the tail renders as
 * it closes is the same entry it renders from once it is final.
 */
function closedCode({ text, lang }: Tokens.Code): string {
  const key = `c\u0000${lang ?? ""}\u0000${text}`;
  let html = blockCache.get(key);
  if (html === undefined) {
    html = codeBlockHtml(text, lang, true);
    blockCache.set(key, html, html.length);
  }
  return html;
}

function finalBlock(links: MarkdownLinks, tok: Token, defs: Links): string {
  if (tok.type === "code") return closedCode(tok as Tokens.Code);
  const key = (links === "files" ? "f\u0000" : "p\u0000") + defsKey(defs) + "\u0000" + tok.raw;
  let html = blockCache.get(key);
  if (html === undefined) {
    html = sanitize(renderWith(finals[links], tok, defs));
    blockCache.set(key, html, html.length);
  }
  return html;
}

function tailBlock(links: MarkdownLinks, block: Block, defs: Links): MdBlock {
  const tok = block.tok;
  if (block.fence || (tok.type === "code" && !fenceClosed(tok.raw))) {
    const { text, lang } = tok as Tokens.Code;
    // The view appends the code as text; the markup is built only if asked for.
    let html: string | undefined;
    return {
      get html() {
        return (html ??= codeBlockHtml(text, lang, false));
      },
      open: { lang: langOf(lang), code: text },
    };
  }
  if (tok.type === "code") return { html: closedCode(tok as Tokens.Code) };
  return { html: renderWith(tails[links], tok, defs) };
}

function render(links: MarkdownLinks, blocks: Block[], defs: Links, final: boolean, prev?: MdBlock[]): MdBlock[] {
  let last = blocks.length - 1;
  while (last >= 0 && blocks[last].tok.type === "space") last--;
  const out: MdBlock[] = [];
  let i = 0;
  for (let b = 0; b <= last; b++) {
    const block = blocks[b];
    const tok = block.tok;
    if (tok.type === "space") continue;
    if (b < last || final) {
      const html = (block.html ??= finalBlock(links, tok, defs));
      // Keep the previous object when nothing changed, so memoized views skip it.
      const p = prev?.[i];
      out.push(p && !p.open && p.html === html ? p : { html });
    } else {
      out.push(tailBlock(links, block, defs));
    }
    i++;
  }
  return out;
}

/**
 * Most chunks of a long code block only add code lines. When the stream
 * ends in an open, unindented fence and the new text has no line that could
 * close it, extend the token as marked would (the body without one trailing
 * newline) instead of lexing the block again.
 */
function extendOpenFence(s: Stream, md: string, delta: string): boolean {
  const last = s.blocks[s.blocks.length - 1];
  const fence = last?.fence;
  if (!fence || last.start + last.tok.raw.length !== s.src.length) return false;
  // The old last line plus the new text: a line that may be a fence ends the fast path.
  const region = fence.line + delta;
  if (/(?:^|\n) {0,3}[`~]/.test(region)) return false;
  const tok = last.tok as Tokens.Code;
  // Strings here only grow by concatenation; nothing copies the block.
  let text = fence.bodyEndsNl ? tok.text + "\n" + delta : tok.text + delta;
  const endsNl = delta.endsWith("\n");
  if (endsNl) text = text.slice(0, -1);
  s.blocks = s.blocks.slice(0, -1).concat({
    start: last.start,
    tok: { ...tok, raw: tok.raw + delta, text },
    fence: { line: region.slice(region.lastIndexOf("\n") + 1), bodyEndsNl: endsNl || (fence.bodyEndsNl && !delta) },
  });
  s.src = md;
  return true;
}

/** Fast-path state for a block that is an open fence at column 0 with a complete opening line. */
function openFenceOf(tok: Token): Block["fence"] {
  if (tok.type !== "code") return undefined;
  const raw = tok.raw;
  if ((raw[0] !== "`" && raw[0] !== "~") || fenceClosed(raw)) return undefined;
  const nl = raw.indexOf("\n");
  if (nl < 0) return undefined;
  return { line: raw.slice(raw.lastIndexOf("\n") + 1), bodyEndsNl: raw.length > nl + 1 && raw.endsWith("\n") };
}

function normalize(md: string): string {
  return md.includes("\r") ? md.replace(/\r\n?/g, "\n") : md;
}

/**
 * Markdown -> HTML, one entry per top-level block. Call it with the whole
 * text so far on every chunk: the work per call is bounded by the last two
 * blocks, not by the message.
 */
export function renderMarkdownBlocks(input: string, links: MarkdownLinks = "plain", o: RenderOptions = {}): MdBlock[] {
  const final = !!o.final;

  // Find the stream this text continues: the longest one it starts with.
  let at = -1;
  for (let i = 0; i < streams.length; i++) {
    const s = streams[i];
    if (s.links !== links || input.length < s.input.length || !input.startsWith(s.input)) continue;
    if (at < 0 || s.input.length > streams[at].input.length) at = i;
  }

  if (at < 0 && final) {
    const md = normalize(input);
    const key = (links === "files" ? "f\u0000" : "p\u0000") + md;
    const hit = docCache.get(key);
    if (hit) return hit;
    const { blocks, defs } = relex(undefined, md);
    const out = render(links, blocks, defs, true);
    docCache.set(key, out, out.reduce((n, b) => n + b.html.length, md.length));
    return out;
  }

  let s = at >= 0 ? streams[at] : undefined;
  if (!s) {
    const md = normalize(input);
    const { blocks, defs } = relex(undefined, md);
    s = { links, input, src: md, blocks, defs, out: [] };
    streams.unshift(s);
    if (streams.length > MAX_STREAMS) streams.pop();
  } else {
    streams.splice(at, 1);
    streams.unshift(s);
    if (s.input !== input) {
      // A CR at the old end may be the first half of a CRLF: normalize from it.
      const cr = s.input.endsWith("\r");
      const delta = normalize(input.slice(s.input.length - (cr ? 1 : 0)));
      const md = cr ? s.src.slice(0, -1) + delta : s.src + delta;
      if (cr || !extendOpenFence(s, md, delta)) {
        const { blocks, defs } = relex(s, md);
        s.blocks = blocks;
        s.defs = defs;
        s.src = md;
      }
      s.input = input;
    } else if (!final) {
      return s.out;
    }
  }
  const out = render(links, s.blocks, s.defs, final, s.out);
  if (!final) s.out = out;
  return out;
}


/** Markdown -> one HTML string (finished text). */
export function renderMarkdown(md: string, links: MarkdownLinks = "plain"): string {
  return renderMarkdownBlocks(md, links, { final: true })
    .map((b) => b.html)
    .join("");
}
