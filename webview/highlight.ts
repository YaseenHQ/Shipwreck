/*
 * Deferred syntax highlighting.
 *
 * Markdown leaves closed code blocks as escaped text marked with
 * `data-hl="<lang>"`. Mounted blocks queue them here; the queue runs in idle
 * time in slices of at most 8 ms, so streaming and typing never wait for it.
 * The highlight.js core and each language are loaded on first use (split
 * chunks; see hlLanguages.ts), so a chat with TypeScript blocks loads the
 * TypeScript grammar and not the other thirty-odd. Output is cached, so a
 * block that scrolls back into view is highlighted at once.
 */

import type { HLJSApi } from "highlight.js";
import { LANGUAGES, languageOf, withNeeds } from "./hlLanguages";

let hljs: HLJSApi | undefined;
let loading: Promise<HLJSApi> | undefined;

function load(): Promise<HLJSApi> {
  return (loading ??= import("highlight.js/lib/core").then((m) => (hljs = m.default)));
}

/* Per grammar: settled once it is registered (or failed to load). */
const grammars = new Map<string, Promise<void>>();
const registered = new Set<string>();

function loadGrammar(name: string): Promise<void> {
  let p = grammars.get(name);
  if (!p) {
    p = Promise.all([load(), LANGUAGES[name].load()])
      .then(([h, m]) => h.registerLanguage(name, m.default))
      .catch(() => undefined)
      .then(() => void registered.add(name));
    grammars.set(name, p);
  }
  return p;
}

/** Whether `tag`'s grammar (with the ones it embeds) is registered, or there is none to load. */
function settled(tag: string): boolean {
  const name = languageOf(tag);
  return !name || withNeeds(name).every((n) => registered.has(n));
}

/** Loads the core and the grammars `tags` name (and embed). Never rejects. */
function prepare(tags: Iterable<string>): Promise<unknown> {
  const names = new Set<string>();
  for (const t of tags) {
    const name = languageOf(t);
    if (name) for (const n of withNeeds(name)) names.add(n);
  }
  return Promise.all([load().catch(() => undefined), ...[...names].map(loadGrammar)]);
}

/* Highlighted HTML by language + code, bounded by characters. */
const cache = new Map<string, string>();
let cached = 0;
const MAX_CACHED = 400_000;

function remember(key: string, html: string): void {
  cache.set(key, html);
  cached += key.length + html.length;
  while (cached > MAX_CACHED && cache.size > 1) {
    const [k, v] = cache.entries().next().value as [string, string];
    cache.delete(k);
    cached -= k.length + v.length;
  }
}

/** Largest block highlighted; beyond it the code stays plain (highlighting cost grows with size). */
const MAX_CODE = 200_000;
const SLICE_MS = 8;

const queue: HTMLElement[] = [];
let scheduled = false;

type IdleDeadline = { timeRemaining(): number };
const idle: (cb: (d: IdleDeadline) => void) => void =
  typeof requestIdleCallback === "function"
    ? (cb) => requestIdleCallback(cb, { timeout: 500 })
    : (cb) => setTimeout(() => cb({ timeRemaining: () => SLICE_MS }), 16);

function keyOf(el: HTMLElement): string | undefined {
  const lang = el.dataset.hl;
  const code = el.textContent ?? "";
  if (!lang || code.length > MAX_CODE) return undefined;
  return `${lang}\u0000${code}`;
}

function apply(el: HTMLElement, html: string): void {
  el.innerHTML = html;
  el.removeAttribute("data-hl");
}

function run(deadline: IdleDeadline): void {
  scheduled = false;
  const h = hljs;
  if (!h) return;
  const started = performance.now();
  const waiting: HTMLElement[] = [];
  while (queue.length) {
    if (performance.now() - started > SLICE_MS || deadline.timeRemaining() <= 0) break;
    const el = queue.shift()!;
    // Gone from the page (scrolled out of the window, or replaced).
    if (!el.isConnected || !el.dataset.hl) continue;
    // Queued after its grammar's load was started: wait for it.
    if (!settled(el.dataset.hl)) {
      waiting.push(el);
      continue;
    }
    const key = keyOf(el);
    if (!key) {
      el.removeAttribute("data-hl");
      continue;
    }
    const hit = cache.get(key);
    if (hit !== undefined) {
      apply(el, hit);
      continue;
    }
    const lang = el.dataset.hl;
    let html: string | undefined;
    if (h.getLanguage(lang)) {
      try {
        html = h.highlight(el.textContent ?? "", { language: lang, ignoreIllegals: true }).value;
      } catch {
        html = undefined;
      }
    }
    if (html === undefined) {
      el.removeAttribute("data-hl");
      continue;
    }
    remember(key, html);
    apply(el, html);
  }
  queue.unshift(...waiting);
  if (queue.length) schedule();
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  const tags = queue.map((el) => el.dataset.hl ?? "");
  if (hljs && tags.every(settled)) idle(run);
  else void prepare(tags).then(() => idle(run));
}

/**
 * Highlight the code blocks under `root` that are waiting for it. Cached
 * results apply synchronously; the rest are queued for idle time.
 */
export function highlightWithin(root: HTMLElement): void {
  const els = root.querySelectorAll<HTMLElement>("code[data-hl]");
  if (!els.length) return;
  for (const el of els) {
    const key = keyOf(el);
    const hit = key && cache.get(key);
    if (hit) apply(el, hit);
    else queue.push(el);
  }
  if (queue.length) schedule();
}

/** Resolves once the queue is empty (tests). */
export async function highlightIdle(): Promise<void> {
  while (queue.length || scheduled) {
    await prepare(queue.map((el) => el.dataset.hl ?? ""));
    run({ timeRemaining: () => SLICE_MS });
    await Promise.resolve();
  }
}
