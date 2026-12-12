/*
 * Deferred syntax highlighting.
 *
 * Markdown leaves closed code blocks as escaped text marked with
 * `data-hl="<lang>"`. Mounted blocks queue them here; the queue runs in idle
 * time in slices of at most 8 ms, so streaming and typing never wait for it.
 * highlight.js is loaded on first use (a split chunk once the webview bundle
 * is built with splitting) and its output is cached, so a block that scrolls
 * back into view is highlighted at once.
 */

type Hljs = typeof import("highlight.js").default;

let hljs: Hljs | undefined;
let loading: Promise<Hljs> | undefined;

function load(): Promise<Hljs> {
  return (loading ??= import("highlight.js/lib/common").then((m) => (hljs = m.default)));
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
  while (queue.length) {
    if (performance.now() - started > SLICE_MS || deadline.timeRemaining() <= 0) break;
    const el = queue.shift()!;
    // Gone from the page (scrolled out of the window, or replaced).
    if (!el.isConnected || !el.dataset.hl) continue;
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
  if (queue.length) schedule();
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  if (hljs) idle(run);
  else void load().then(() => idle(run));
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
  await load();
  while (queue.length || scheduled) {
    run({ timeRemaining: () => SLICE_MS });
    await Promise.resolve();
  }
}
