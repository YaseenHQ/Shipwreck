/**
 * Thread storage for 0.2.0 (`ThreadStorePort`): an append-only journal per
 * thread, blobs for bulky values, a small meta index, and per-thread queues.
 *
 * Writes are O(changed entries): transcript ops are coalesced and journaled
 * at most `throttleMs` after the first unsaved op, and each flush appends
 * one line per changed entry. Reads are tail-first. At most a few threads
 * stay resident; threads with unsaved work or pinned by the host never leave.
 *
 * Layout under `dir`: `index.json` (ThreadMeta[], as in 0.1.x),
 * `journals/<id>.jsonl`, `journals/<id>.refs` (blob ids the journal uses),
 * `blobs/`, `queues/<id>.json`; 0.1.x `threads/<id>.json` files migrate on
 * first access.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import type { BlobRef, Clock, Disposable, Entry, EntryKey, EntryPage, QueueItem, ThreadStorePort, TxOp } from "../protocol";
import type { ThreadMeta } from "../types";
import { BlobStore } from "./blobs";
import {
  compactJournal,
  encodeEntry,
  hydrateEntry,
  type JournalIndex,
  JournalWriter,
  type Loc,
  readEntries,
  removeLine,
  scanJournal,
  upsertLine,
} from "./journal";
import { fileSafe, legacyThreadFile, migrateEntries, readLegacyThread, removeLegacyBackup, retireLegacyThread } from "./migrate";

export interface JournalStoreOptions {
  clock?: Clock;
  /** Longest an op waits before it is journaled. */
  throttleMs?: number;
  /** Threads kept open in memory, not counting pinned or unsaved ones. */
  resident?: number;
  /** Deleted together with a thread. */
  changeRecords?: { deleteThread(threadId: string): Promise<void> };
}

/** Compaction rewrites a journal past twice its live size, once it is at least this big. */
const COMPACT_MIN_BYTES = 64 * 1024;
/** Materialized entries kept per open thread beyond the unsaved ones. */
const CACHE_ENTRIES = 256;

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout(cb, ms) {
    const t = setTimeout(cb, ms);
    return { dispose: () => clearTimeout(t) };
  },
};

interface OpenThread {
  id: string;
  file: string;
  disk: JournalIndex;
  /** Live keys in transcript order; null until the key's first line is written. */
  keys: Map<EntryKey, Loc | null>;
  cache: Map<EntryKey, Entry>;
  dirty: Set<EntryKey>;
  /** Keys removed since the last write that have lines on disk. */
  removed: Set<EntryKey>;
  refs?: Set<string>;
  writer: JournalWriter;
  lastUsed: number;
  tail: Promise<unknown>;
  busy: number;
}

export class JournalThreadStore implements ThreadStorePort {
  private readonly clock: Clock;
  private readonly throttleMs: number;
  private readonly maxResident: number;
  private readonly blobs: BlobStore;
  private readonly meta = new Map<string, ThreadMeta>();
  private metaDirty = false;
  private readonly open = new Map<string, OpenThread>();
  private readonly opening = new Map<string, Promise<OpenThread>>();
  private readonly pending = new Map<string, TxOp[]>();
  private readonly pinned = new Set<string>();
  private readonly queueWrites = new Map<string, Promise<void>>();
  private timer?: Disposable;
  private metaTail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly o: JournalStoreOptions = {},
  ) {
    this.clock = o.clock ?? realClock;
    this.throttleMs = o.throttleMs ?? 1000;
    this.maxResident = o.resident ?? 5;
    this.blobs = new BlobStore(path.join(dir, "blobs"));
  }

  /** Loads the meta index; call once before use. */
  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(this.dir, "index.json"), "utf8")) as ThreadMeta[];
      for (const t of raw) this.meta.set(t.id, t);
    } catch {
      /* none yet */
    }
  }

  /* ---------- meta ---------- */

  listMeta(): ThreadMeta[] {
    return [...this.meta.values()];
  }

  getMeta(threadId: string): ThreadMeta | undefined {
    return this.meta.get(threadId);
  }

  putMeta(meta: ThreadMeta): void {
    this.meta.set(meta.id, { ...meta, updatedAt: meta.updatedAt || this.clock.now() });
    this.metaDirty = true;
    this.schedule();
  }

  updateMeta(threadId: string, patch: Partial<ThreadMeta>): void {
    const t = this.meta.get(threadId);
    if (!t) return;
    this.meta.set(threadId, { ...t, ...patch, id: threadId });
    this.metaDirty = true;
    this.schedule();
  }

  /* ---------- residency ---------- */

  /** Keeps a thread open (live sessions, open views) regardless of the LRU. */
  pin(threadId: string): void {
    this.pinned.add(threadId);
  }

  unpin(threadId: string): void {
    this.pinned.delete(threadId);
    this.evict();
  }

  /** Threads currently held in memory. */
  residentThreads(): string[] {
    return [...this.open.keys()];
  }

  private journalFile(id: string): string {
    return path.join(this.dir, "journals", `${fileSafe(id)}.jsonl`);
  }

  private refsFile(id: string): string {
    return path.join(this.dir, "journals", `${fileSafe(id)}.refs`);
  }

  private async openThread(id: string): Promise<OpenThread> {
    const hit = this.open.get(id);
    if (hit) {
      hit.lastUsed = this.clock.now();
      return hit;
    }
    let p = this.opening.get(id);
    if (!p) {
      p = this.load1(id).finally(() => this.opening.delete(id));
      this.opening.set(id, p);
    }
    return p;
  }

  private async load1(id: string): Promise<OpenThread> {
    const file = this.journalFile(id);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) await this.migrate(id, file);
    else if (fs.existsSync(`${legacyThreadFile(this.dir, id)}.bak`)) await removeLegacyBackup(this.dir, id);
    const disk = await scanJournal(file);
    const t: OpenThread = {
      id,
      file,
      disk,
      keys: new Map(disk.keys),
      cache: new Map(),
      dirty: new Set(),
      removed: new Set(),
      writer: new JournalWriter(file, id),
      lastUsed: this.clock.now(),
      tail: Promise.resolve(),
      busy: 0,
    };
    this.open.set(id, t);
    return t;
  }

  /** 0.1.x thread → journal, written whole; the old file is kept as `.bak` until the next open. */
  private async migrate(id: string, file: string): Promise<void> {
    const legacy = await readLegacyThread(this.dir, id);
    if (!legacy) return;
    const entries = await migrateEntries(legacy, (data, mime) => this.blobs.put(data, mime));
    const lines: string[] = [];
    const refs = new Set<string>();
    for (const e of entries) {
      const enc = encodeEntry(e);
      for (const w of enc.writes) await this.blobs.write(w.ref.id, Buffer.from(w.data, "utf8"));
      for (const r of enc.refs) refs.add(r);
      lines.push(upsertLine(e.key, enc.json));
    }
    const w = new JournalWriter(file, id);
    await w.append(0, lines.join(""));
    await w.close();
    if (refs.size) await fsp.writeFile(this.refsFile(id), [...refs].map((r) => `${r}\n`).join(""));
    await retireLegacyThread(this.dir, id);
  }

  private evict(): void {
    while (this.open.size > this.maxResident) {
      let victim: OpenThread | undefined;
      for (const t of this.open.values()) {
        const idle =
          !this.pinned.has(t.id) && !this.pending.has(t.id) && !t.dirty.size && !t.removed.size && !t.busy;
        if (idle && (!victim || t.lastUsed < victim.lastUsed)) victim = t;
      }
      if (!victim) return;
      this.open.delete(victim.id);
      void victim.writer.close();
    }
  }

  /** Runs `fn` on the open thread, one job at a time per thread. */
  private async withThread<T>(id: string, fn: (t: OpenThread) => Promise<T>): Promise<T> {
    const t = await this.openThread(id);
    t.busy++;
    const run = async () => fn(t);
    const next = t.tail.then(run, run);
    t.tail = next.catch(() => undefined);
    try {
      return await next;
    } finally {
      t.busy--;
      t.lastUsed = this.clock.now();
      this.evict();
    }
  }

  /* ---------- transcript ---------- */

  append(threadId: string, ops: readonly TxOp[]): void {
    if (!ops.length) return;
    const q = this.pending.get(threadId);
    if (q) q.push(...ops);
    else this.pending.set(threadId, [...ops]);
    this.schedule();
  }

  async loadTail(threadId: string, n: number): Promise<EntryPage> {
    return this.withThread(threadId, async (t) => {
      await this.applyPending(t);
      const keys = [...t.keys.keys()];
      const from = Math.max(0, keys.length - n);
      return { entries: await this.materialize(t, keys.slice(from)), hasMore: from > 0 };
    });
  }

  async loadPage(threadId: string, beforeKey: EntryKey, n: number): Promise<EntryPage> {
    return this.withThread(threadId, async (t) => {
      await this.applyPending(t);
      const keys = [...t.keys.keys()];
      const end = keys.indexOf(beforeKey);
      if (end < 0) return { entries: [], hasMore: false };
      const from = Math.max(0, end - n);
      return { entries: await this.materialize(t, keys.slice(from, end)), hasMore: from > 0 };
    });
  }

  private async materialize(t: OpenThread, keys: EntryKey[]): Promise<Entry[]> {
    const missing = keys.filter((k) => !t.cache.has(k));
    if (missing.length) {
      const locs = missing.map((k) => t.keys.get(k)!);
      const read = await readEntries(t.file, locs);
      await Promise.all(
        read.map(async (e, i) => {
          if (e) t.cache.set(missing[i], await hydrateEntry(e, this.blobs));
        }),
      );
    }
    return keys.map((k) => t.cache.get(k)).filter((e): e is Entry => !!e);
  }

  private async entryOf(t: OpenThread, key: EntryKey): Promise<Entry | undefined> {
    if (t.cache.has(key)) return t.cache.get(key);
    if (!t.keys.get(key)) return undefined;
    return (await this.materialize(t, [key]))[0];
  }

  private async applyPending(t: OpenThread): Promise<void> {
    const ops = this.pending.get(t.id);
    if (!ops) return;
    this.pending.delete(t.id);
    for (const op of ops) {
      if (op.op === "upsert") {
        const k = op.entry.key;
        t.cache.set(k, op.entry);
        if (!t.keys.has(k)) t.keys.set(k, null);
        t.dirty.add(k);
        continue;
      }
      if (op.op === "remove") {
        const loc = t.keys.get(op.key);
        if (loc === undefined) continue;
        t.keys.delete(op.key);
        t.cache.delete(op.key);
        t.dirty.delete(op.key);
        if (loc || t.disk.keys.has(op.key)) t.removed.add(op.key);
        continue;
      }
      const prev = await this.entryOf(t, op.key);
      if (!prev) continue;
      t.cache.set(op.key, applyOp(prev, op));
      t.dirty.add(op.key);
    }
  }

  /* ---------- writing ---------- */

  private schedule(): void {
    // A max-wait timer, not a debounce: streaming must not postpone saving forever.
    this.timer ??= this.clock.setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch((e) => console.warn("[shipwreck] thread store flush failed", e));
    }, this.throttleMs);
  }

  async flush(): Promise<void> {
    this.timer?.dispose();
    this.timer = undefined;
    const ids = new Set([...this.pending.keys(), ...[...this.open.values()].filter((t) => t.dirty.size || t.removed.size).map((t) => t.id)]);
    await Promise.all([...ids].map((id) => this.withThread(id, (t) => this.write(t))));
    if (this.metaDirty) await this.writeMeta();
    await Promise.all([...this.queueWrites.values()]);
  }

  private async write(t: OpenThread): Promise<void> {
    await this.applyPending(t);
    if (!t.dirty.size && !t.removed.size) return;
    const dirty = [...t.dirty];
    const removed = [...t.removed];
    t.dirty.clear();
    t.removed.clear();
    try {
      // Removes first: a key removed and upserted again in one batch ends up live, at the end.
      const lines: string[] = removed.map(removeLine);
      const newRefs: string[] = [];
      t.refs ??= await this.readRefs(t.id);
      for (const key of dirty) {
        const entry = t.cache.get(key);
        if (!entry) continue;
        const enc = encodeEntry(entry);
        for (const w of enc.writes) await this.blobs.write(w.ref.id, Buffer.from(w.data, "utf8"));
        for (const r of enc.refs) {
          if (!t.refs.has(r)) {
            t.refs.add(r);
            newRefs.push(r);
          }
        }
        lines.push(upsertLine(key, enc.json));
      }
      if (newRefs.length) await fsp.appendFile(this.refsFile(t.id), newRefs.map((r) => `${r}\n`).join(""));
      const text = lines.join("");
      const res = await t.writer.append(t.disk.size, text);
      if (res.headerLen) {
        t.disk.headerLen = res.headerLen;
        t.disk.live += res.headerLen;
      }
      for (const key of removed) {
        const prev = t.disk.keys.get(key);
        if (prev) t.disk.live -= prev.len;
        t.disk.keys.delete(key);
      }
      let li = removed.length;
      let off = res.base + lines.slice(0, li).reduce((n, l) => n + Buffer.byteLength(l), 0);
      for (const key of dirty) {
        if (!t.cache.has(key)) continue;
        const len = Buffer.byteLength(lines[li++]);
        const prev = t.disk.keys.get(key);
        if (prev) t.disk.live -= prev.len;
        const loc = { off, len };
        t.disk.keys.set(key, loc);
        t.disk.live += len;
        if (t.keys.has(key)) t.keys.set(key, loc);
        off += len;
      }
      t.disk.size = res.size;
      if (t.disk.size > COMPACT_MIN_BYTES && t.disk.size > 2 * t.disk.live) await this.compact(t);
      this.trimCache(t);
    } catch (e) {
      for (const k of dirty) if (t.keys.has(k)) t.dirty.add(k);
      for (const k of removed) t.removed.add(k);
      throw e;
    }
  }

  private async compact(t: OpenThread): Promise<void> {
    // Windows cannot replace a file that is open.
    await t.writer.close();
    // Pending keys (no line yet) cannot exist here: write() just gave every live key a line.
    const disk = await compactJournal(t.file, { ...t.disk, keys: new Map([...t.keys].filter((kv): kv is [EntryKey, Loc] => !!kv[1])) }, t.id);
    t.disk = disk;
    for (const [k, loc] of disk.keys) t.keys.set(k, loc);
  }

  private trimCache(t: OpenThread): void {
    if (t.cache.size <= CACHE_ENTRIES * 2) return;
    for (const k of t.cache.keys()) {
      if (t.cache.size <= CACHE_ENTRIES) break;
      if (!t.dirty.has(k)) t.cache.delete(k);
    }
  }

  private async readRefs(id: string): Promise<Set<string>> {
    try {
      return new Set((await fsp.readFile(this.refsFile(id), "utf8")).split("\n").filter(Boolean));
    } catch {
      return new Set();
    }
  }

  private writeMeta(): Promise<void> {
    this.metaDirty = false;
    const run = async () => {
      try {
        await writeAtomic(path.join(this.dir, "index.json"), JSON.stringify(this.listMeta()));
      } catch (e) {
        this.metaDirty = true;
        throw e;
      }
    };
    const next = this.metaTail.then(run, run);
    this.metaTail = next.catch(() => undefined);
    return next;
  }

  /* ---------- delete ---------- */

  async deleteThread(threadId: string): Promise<void> {
    this.pending.delete(threadId);
    this.pinned.delete(threadId);
    this.meta.delete(threadId);
    this.metaDirty = true;
    const t = this.open.get(threadId);
    if (t) {
      await t.tail;
      this.open.delete(threadId);
      await t.writer.close();
    }
    await this.queueWrites.get(threadId);
    const mine = await this.readRefs(threadId);
    const journals = path.join(this.dir, "journals");
    const shared = new Set<string>();
    for (const name of await fsp.readdir(journals).catch(() => [] as string[])) {
      if (!name.endsWith(".refs") || name === path.basename(this.refsFile(threadId))) continue;
      for (const r of (await fsp.readFile(path.join(journals, name), "utf8").catch(() => "")).split("\n")) if (r) shared.add(r);
    }
    await this.blobs.delete([...mine].filter((r) => !shared.has(r)));
    await fsp.rm(this.journalFile(threadId), { force: true });
    await fsp.rm(this.refsFile(threadId), { force: true });
    await fsp.rm(this.queueFile(threadId), { force: true });
    const legacy = legacyThreadFile(this.dir, threadId);
    for (const f of [legacy, `${legacy}.bak`, `${legacy}.images`]) await fsp.rm(f, { recursive: true, force: true });
    await this.o.changeRecords?.deleteThread(threadId);
    await this.writeMeta();
  }

  /* ---------- queue ---------- */

  private queueFile(id: string): string {
    return path.join(this.dir, "queues", `${fileSafe(id)}.json`);
  }

  saveQueue(threadId: string, items: QueueItem[]): void {
    const body = JSON.stringify(items);
    const prev = this.queueWrites.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(() => (items.length ? writeAtomic(this.queueFile(threadId), body) : fsp.rm(this.queueFile(threadId), { force: true })))
      .catch((e) => console.warn("[shipwreck] could not save the queue", e));
    this.queueWrites.set(threadId, next);
  }

  async loadQueue(threadId: string): Promise<QueueItem[]> {
    await this.queueWrites.get(threadId);
    try {
      return JSON.parse(await fsp.readFile(this.queueFile(threadId), "utf8")) as QueueItem[];
    } catch {
      return [];
    }
  }

  /* ---------- blobs ---------- */

  putBlob(data: string | Uint8Array, mimeType?: string): Promise<BlobRef> {
    return this.blobs.put(data, mimeType);
  }

  getBlob(ref: BlobRef): Promise<Uint8Array | undefined> {
    return this.blobs.get(ref);
  }

  /** Flushes and closes every open journal. */
  async dispose(): Promise<void> {
    await this.flush();
    for (const t of this.open.values()) await t.writer.close();
    this.open.clear();
  }
}

/** One transcript op on an immutable entry; returns a new entry. */
export function applyOp(e: Entry, op: Exclude<TxOp, { op: "upsert" } | { op: "remove" }>): Entry {
  switch (op.op) {
    case "append": {
      if (!("parts" in e) || !Array.isArray(e.parts)) return e;
      const parts = [...e.parts];
      const cur = parts[op.part];
      if (op.part === parts.length) parts.push({ type: "text", text: op.text });
      else if (cur && cur.type === "text") parts[op.part] = { type: "text", text: cur.text + op.text };
      else return e;
      return { ...e, parts } as Entry;
    }
    case "push":
      if (op.field === "parts" && "parts" in e && Array.isArray(e.parts)) return { ...e, parts: [...e.parts, op.item] } as Entry;
      if (op.field === "content" && e.kind === "tool_call") return { ...e, content: [...e.content, op.item] } as Entry;
      return e;
    case "patch":
      return { ...e, ...op.fields, key: e.key, kind: e.kind } as Entry;
  }
}

async function writeAtomic(file: string, body: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  await fsp.writeFile(tmp, body);
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      // Windows: a scanner can hold the target briefly.
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EEXIST") && attempt < 5) {
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
        continue;
      }
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }
}
