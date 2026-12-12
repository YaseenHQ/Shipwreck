/*
 * The registry catalog, cached on disk and revalidated only on user intent.
 *
 * Disk: `<dir>/registry.json` (the raw body) and `<dir>/meta.json`
 * (`{url, etag, lastModified, bodySha256, checkedAt}`), both written to a temp
 * file and renamed. Several VS Code windows share them: `checkedAt` in
 * meta.json lets a second window reuse the first one's check.
 *
 * - Construction reads nothing, fetches nothing and arms no timer.
 * - The first `agents()` call reads the disk cache once and fires no event.
 * - `revalidate("picker")` checks when the cache is older than 10 min,
 *   `revalidate("view")` when it is older than 12 h, `revalidate("force")`
 *   always. Calls are single-flight.
 * - A 304 touches `checkedAt` only; a 200 with an unchanged body hash
 *   rewrites no body and fires nothing; a changed body fires exactly once.
 * - On error the cache is kept and `status().error` explains it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Event } from "../protocol";
import { parseRegistry, type RegistryAgent, type RegistryDocument } from "./registryDoc";
import { anySignal, Emitter, sha256Hex, writeFileAtomic } from "./util";

export const DEFAULT_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export const PICKER_TTL_MS = 10 * 60_000;
export const VIEW_TTL_MS = 12 * 60 * 60_000;
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;

export type RevalidateReason = "picker" | "view" | "force";

interface Meta {
  url: string;
  etag?: string;
  lastModified?: string;
  bodySha256?: string;
  checkedAt?: number;
}

export interface RegistryStatus {
  /** A revalidation is in flight. */
  loading: boolean;
  /** When the cached catalog was last confirmed current. */
  checkedAt?: number;
  /** Whether any catalog is available (from disk or network). */
  hasCatalog: boolean;
  /** The last revalidation failed; the cached catalog (if any) is still served. */
  error?: string;
}

export interface RegistryStoreOptions {
  /** `globalStorage/registry`. */
  dir: string;
  /** Current `shipwreck.registryUrl` (or the default). */
  url: () => string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Aborted on deactivate. */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export class RegistryStore {
  private readonly emitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.emitter.event;

  private doc: RegistryDocument | undefined;
  private docSha: string | undefined;
  private loaded = false;
  private inflight: Promise<void> | undefined;
  private inflightReason: RevalidateReason | undefined;
  private lastError: string | undefined;
  private meta: Meta | undefined;

  constructor(private readonly o: RegistryStoreOptions) {}

  private get bodyFile(): string {
    return path.join(this.o.dir, "registry.json");
  }

  private get metaFile(): string {
    return path.join(this.o.dir, "meta.json");
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Agents from the cached catalog; reads the disk cache on first use. */
  agents(): RegistryAgent[] {
    this.loadOnce();
    return this.doc?.agents ?? [];
  }

  agent(id: string): RegistryAgent | undefined {
    return this.agents().find((a) => a.id === id);
  }

  /** Hash of the catalog body in use; changes exactly when the catalog changes. */
  bodyHash(): string | undefined {
    this.loadOnce();
    return this.docSha;
  }

  status(): RegistryStatus {
    this.loadOnce();
    return {
      loading: !!this.inflight,
      checkedAt: this.meta?.checkedAt,
      hasCatalog: !!this.doc,
      ...(this.lastError && { error: this.lastError }),
    };
  }

  private loadOnce(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.meta = readJson<Meta>(this.metaFile);
    try {
      const text = fs.readFileSync(this.bodyFile, "utf8");
      this.doc = parseRegistry(text);
      this.docSha = sha256Hex(text);
    } catch {
      /* no cache yet, or an unreadable one: the first revalidation replaces it */
    }
  }

  /**
   * Revalidate when the cache is stale for `reason`. Never rejects. Joins a
   * check in flight; a forced check waits for a non-forced one, then runs.
   */
  revalidate(reason: RevalidateReason): Promise<void> {
    this.loadOnce();
    if (this.inflight && reason === "force" && this.inflightReason !== "force") {
      return this.inflight.then(() => this.revalidate("force"));
    }
    if (!this.inflight) {
      this.inflightReason = reason;
      this.inflight = this.check(reason).finally(() => (this.inflight = undefined));
    }
    return this.inflight;
  }

  private async check(reason: RevalidateReason): Promise<void> {
    const url = this.o.url() || DEFAULT_REGISTRY_URL;
    // Another window may have checked since we loaded: re-read the shared meta.
    const disk = readJson<Meta>(this.metaFile);
    if (disk?.url === url && disk.bodySha256 && disk.bodySha256 !== this.docSha) this.adoptDiskBody(disk);
    else if (disk) this.meta = disk;
    const meta: Meta = this.meta?.url === url ? { ...this.meta } : { url };
    const ttl = reason === "force" ? 0 : reason === "picker" ? PICKER_TTL_MS : VIEW_TTL_MS;
    if (meta.checkedAt !== undefined && this.doc && this.now() - meta.checkedAt < ttl) return;

    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (this.doc && meta.etag) headers["if-none-match"] = meta.etag;
      if (this.doc && meta.lastModified) headers["if-modified-since"] = meta.lastModified;
      const signal = anySignal([AbortSignal.timeout(this.o.timeoutMs ?? TIMEOUT_MS), this.o.signal]);
      const res = await (this.o.fetch ?? fetch)(url, { headers, signal });
      const next: Meta = {
        url,
        etag: res.headers.get("etag") ?? meta.etag,
        lastModified: res.headers.get("last-modified") ?? meta.lastModified,
        bodySha256: meta.bodySha256,
        checkedAt: this.now(),
      };
      if (res.status === 304 && this.doc) {
        await res.body?.cancel().catch(() => undefined);
        await this.saveMeta(next);
        this.lastError = undefined;
        return;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${res.status}`);
      }
      const body = await readCapped(res, this.o.maxBytes ?? MAX_BYTES);
      const text = body.toString("utf8");
      const sha = sha256Hex(text);
      if (sha === this.docSha) {
        await this.saveMeta({ ...next, bodySha256: sha });
        this.lastError = undefined;
        return;
      }
      const doc = parseRegistry(text);
      await writeFileAtomic(this.bodyFile, text);
      await this.saveMeta({ ...next, bodySha256: sha });
      this.doc = doc;
      this.docSha = sha;
      this.lastError = undefined;
      this.emitter.fire();
    } catch (e) {
      if (this.o.signal?.aborted) return;
      const msg = e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : e.message) : String(e);
      this.lastError = `Could not reach the agent registry (${msg}).`;
    }
  }

  private adoptDiskBody(meta: Meta): void {
    try {
      const text = fs.readFileSync(this.bodyFile, "utf8");
      const sha = sha256Hex(text);
      if (sha !== meta.bodySha256) return;
      this.doc = parseRegistry(text);
      this.docSha = sha;
      this.meta = meta;
      this.emitter.fire();
    } catch {
      /* torn or foreign file: our own revalidation replaces it */
    }
  }

  private async saveMeta(meta: Meta): Promise<void> {
    this.meta = meta;
    await writeFileAtomic(this.metaFile, JSON.stringify(meta));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Read a response body, failing as soon as it exceeds `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`response larger than ${max} bytes`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`response larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
