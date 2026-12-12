/*
 * Agent icons as files, exposed to the webview by URI (never inline SVG).
 *
 * - Lazy: construction reads nothing; the index is read on first use.
 * - An icon is fetched when its agent is first shown (`ensure`), not for the
 *   whole catalog at once. 5 s timeout, streamed 64 KB cap, and a negative
 *   cache so a broken icon URL is not retried on every render.
 * - A stored registry icon is revalidated (If-None-Match) only when the
 *   registry body changed and the icon is more than 7 days old.
 * - Registry icons are 16x16 currentColor by registry rule, so they always
 *   render as a mask; custom icons are masked only when monochrome.
 * - File names carry a content hash, so a changed icon gets a new URI.
 * - Change events are debounced by 250 ms.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Clock, Event } from "../protocol";
import { readCapped } from "./registryStore";
import { sanitizeSvg, svgIsMono } from "./svg";
import { anySignal, debounce, Emitter, realClock, sha256Hex, writeFileAtomic } from "./util";

interface IconMeta {
  file: string;
  source: string;
  etag?: string;
  fetchedAt: number;
  registryHash?: string;
  mono: boolean;
}

interface Index {
  icons: Record<string, IconMeta>;
  /** id → time of the last failed fetch. */
  failed: Record<string, number>;
}

export interface IconStoreOptions {
  /** `globalStorage/icons`. */
  dir: string;
  fetch?: typeof fetch;
  clock?: Clock;
  /** Aborted on deactivate. */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  debounceMs?: number;
  /** How long a failed fetch is not retried (default 6 h). */
  retryAfterMs?: number;
  /** Minimum age before a registry icon is revalidated (default 7 days). */
  revalidateAfterMs?: number;
}

export interface StoredIcon {
  /** Absolute path of the sanitized SVG. */
  path: string;
  /** Render as a mask in the theme's foreground color. */
  mono: boolean;
}

export interface EnsureOptions {
  /** The registry body hash the icon was listed under (registry icons only). */
  registryHash?: string;
  /** Registry icons are monochrome by registry rule. */
  registry?: boolean;
}

const safeName = (id: string) => id.replace(/[^\w.-]/g, "_");

export class IconStore {
  private readonly emitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.emitter.event;
  private readonly changed: ReturnType<typeof debounce>;
  private index: Index | undefined;
  private readonly pending = new Map<string, Promise<void>>();
  private saving: Promise<void> = Promise.resolve();
  private readonly clock: Clock;

  constructor(private readonly o: IconStoreOptions) {
    this.clock = o.clock ?? realClock;
    this.changed = debounce(() => this.emitter.fire(), o.debounceMs ?? 250, this.clock);
  }

  private get indexFile(): string {
    return path.join(this.o.dir, "index.json");
  }

  private load(): Index {
    if (this.index) return this.index;
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, "utf8")) as Partial<Index>;
      this.index = { icons: raw.icons ?? {}, failed: raw.failed ?? {} };
    } catch {
      this.index = { icons: {}, failed: {} };
    }
    return this.index;
  }

  get(id: string): StoredIcon | undefined {
    const meta = this.load().icons[safeName(id)];
    return meta && { path: path.join(this.o.dir, meta.file), mono: meta.mono };
  }

  /** Fetch or refresh `id`'s icon in the background when needed. Never throws. */
  ensure(id: string, source: string | undefined, o: EnsureOptions = {}): void {
    if (!source || this.pending.has(id) || this.o.signal?.aborted) return;
    const key = safeName(id);
    const idx = this.load();
    const meta = idx.icons[key];
    const now = this.clock.now();
    const remote = /^https:/i.test(source);
    let revalidate = false;
    if (meta && meta.source === source) {
      if (remote) {
        const stale = now - meta.fetchedAt > (this.o.revalidateAfterMs ?? 7 * 24 * 3600_000);
        if (!(o.registryHash && meta.registryHash !== o.registryHash && stale)) return;
        revalidate = true;
      } else if (!localChanged(source, meta.fetchedAt)) {
        return;
      }
    } else if (now - (idx.failed[key] ?? -Infinity) < (this.o.retryAfterMs ?? 6 * 3600_000)) {
      return;
    }
    const job = this.fetchIcon(key, source, remote, revalidate ? meta : undefined, o)
      .catch(() => {
        this.load().failed[key] = this.clock.now();
        return this.save();
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, job);
  }

  /** Resolves when every fetch started so far has settled (tests, deactivate). */
  async whenIdle(): Promise<void> {
    while (this.pending.size) await Promise.all(this.pending.values());
    await this.saving;
  }

  private async fetchIcon(key: string, source: string, remote: boolean, prev: IconMeta | undefined, o: EnsureOptions): Promise<void> {
    const max = this.o.maxBytes ?? 64 * 1024;
    let raw: string;
    let etag: string | undefined;
    if (remote) {
      const signal = anySignal([AbortSignal.timeout(this.o.timeoutMs ?? 5000), this.o.signal]);
      const headers: Record<string, string> = { accept: "image/svg+xml" };
      if (prev?.etag) headers["if-none-match"] = prev.etag;
      const res = await (this.o.fetch ?? fetch)(source, { headers, signal });
      if (res.status === 304 && prev) {
        await res.body?.cancel().catch(() => undefined);
        this.load().icons[key] = { ...prev, fetchedAt: this.clock.now(), registryHash: o.registryHash };
        return this.save();
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      raw = (await readCapped(res, max)).toString("utf8");
      etag = res.headers.get("etag") ?? undefined;
    } else {
      if (!/\.svg$/i.test(source) || !path.isAbsolute(source)) throw new Error("not an absolute .svg path");
      if ((await fsp.stat(source)).size > max) throw new Error("icon too large");
      raw = await fsp.readFile(source, "utf8");
    }
    const svg = sanitizeSvg(raw);
    if (!svg) throw new Error("not an SVG");
    const file = `${key}-${sha256Hex(svg).slice(0, 12)}.svg`;
    await writeFileAtomic(path.join(this.o.dir, file), svg);
    const idx = this.load();
    const old = idx.icons[key]?.file;
    idx.icons[key] = {
      file,
      source,
      ...(etag && { etag }),
      fetchedAt: this.clock.now(),
      ...(o.registryHash && { registryHash: o.registryHash }),
      mono: o.registry ? true : svgIsMono(svg),
    };
    delete idx.failed[key];
    if (old && old !== file) await fsp.rm(path.join(this.o.dir, old), { force: true }).catch(() => undefined);
    await this.save();
    if (old !== file) this.changed.trigger();
  }

  private save(): Promise<void> {
    const snapshot = JSON.stringify(this.load());
    this.saving = this.saving.then(() => writeFileAtomic(this.indexFile, snapshot)).catch(() => undefined);
    return this.saving;
  }

  dispose(): void {
    this.changed.dispose();
    this.emitter.dispose();
  }
}

function localChanged(file: string, since: number): boolean {
  try {
    return fs.statSync(file).mtimeMs > since;
  } catch {
    return false;
  }
}
