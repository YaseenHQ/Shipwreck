/**
 * One thread's transcript as an append-only JSONL journal:
 *
 *   {"op":"header","version":1,"threadId":"…"}
 *   {"op":"upsert","key":"agent_message:m1","entry":{…}}
 *   {"op":"remove","key":"notice:n3"}
 *
 * The latest upsert of a key is its value; a key's position is where it was
 * first upserted after its last remove. Opening scans only the line
 * prefixes (op and key), and entries are parsed when read, so the cost of
 * showing the tail does not grow with the history. A torn last line from a
 * crash is ignored and cut off before the next append.
 */
import * as crypto from "crypto";
import * as fsp from "fs/promises";
import type { BlobRef, Entry, EntryKey } from "../protocol";
import type { BlobStore } from "./blobs";

export const JOURNAL_VERSION = 1;

export interface Loc {
  off: number;
  len: number;
}

export interface JournalIndex {
  /** Live keys in transcript order, with the line of their latest value. */
  keys: Map<EntryKey, Loc>;
  /** Bytes of complete lines; a torn tail beyond this is dropped on the next append. */
  size: number;
  /** Bytes of the header and the live lines: what a compaction would keep. */
  live: number;
  headerLen: number;
  version: number;
}

const UPSERT = Buffer.from('{"op":"upsert","key":');
const REMOVE = Buffer.from('{"op":"remove","key":');

export function headerLine(threadId: string): string {
  return `${JSON.stringify({ op: "header", version: JOURNAL_VERSION, threadId })}\n`;
}

export function upsertLine(key: EntryKey, entryJson: string): string {
  return `{"op":"upsert","key":${JSON.stringify(key)},"entry":${entryJson}}\n`;
}

export function removeLine(key: EntryKey): string {
  return `{"op":"remove","key":${JSON.stringify(key)}}\n`;
}

/** Reads the JSON string that starts at `at` (a quote) without parsing the rest of the line. */
function readKey(buf: Buffer, at: number, end: number): string | undefined {
  if (buf[at] !== 0x22) return undefined;
  let i = at + 1;
  let escaped = false;
  for (; i < end; i++) {
    const c = buf[i];
    if (escaped) escaped = false;
    else if (c === 0x5c) escaped = true;
    else if (c === 0x22) break;
  }
  if (i >= end) return undefined;
  try {
    return JSON.parse(buf.toString("utf8", at, i + 1)) as string;
  } catch {
    return undefined;
  }
}

function startsWith(buf: Buffer, at: number, prefix: Buffer): boolean {
  return buf.length - at >= prefix.length && buf.compare(prefix, 0, prefix.length, at, at + prefix.length) === 0;
}

/** Builds the index from the file; a missing file is an empty journal. */
export async function scanJournal(file: string): Promise<JournalIndex> {
  const keys = new Map<EntryKey, Loc>();
  let buf: Buffer;
  try {
    buf = await fsp.readFile(file);
  } catch {
    return { keys, size: 0, live: 0, headerLen: 0, version: JOURNAL_VERSION };
  }
  let live = 0;
  let headerLen = 0;
  let version = JOURNAL_VERSION;
  let off = 0;
  for (;;) {
    const nl = buf.indexOf(10, off);
    if (nl < 0) break;
    const len = nl + 1 - off;
    if (startsWith(buf, off, UPSERT)) {
      const key = readKey(buf, off + UPSERT.length, nl);
      if (key !== undefined) {
        const prev = keys.get(key);
        if (prev) live -= prev.len;
        keys.set(key, { off, len });
        live += len;
      }
    } else if (startsWith(buf, off, REMOVE)) {
      const key = readKey(buf, off + REMOVE.length, nl);
      const prev = key === undefined ? undefined : keys.get(key);
      if (prev) {
        live -= prev.len;
        keys.delete(key!);
      }
    } else if (off === 0) {
      try {
        const h = JSON.parse(buf.toString("utf8", 0, nl)) as { op?: string; version?: number };
        if (h.op === "header") {
          headerLen = len;
          version = h.version ?? JOURNAL_VERSION;
        }
      } catch {
        /* not a header */
      }
    }
    off = nl + 1;
  }
  return { keys, size: off, live: live + headerLen, headerLen, version };
}

/** Reads whole lines by location; a line that no longer parses comes back undefined. */
export async function readEntries(file: string, locs: Loc[]): Promise<(Entry | undefined)[]> {
  if (!locs.length) return [];
  const fh = await fsp.open(file, "r");
  try {
    return await Promise.all(
      locs.map(async (l) => {
        const b = Buffer.allocUnsafe(l.len);
        await fh.read(b, 0, l.len, l.off);
        try {
          return (JSON.parse(b.toString("utf8")) as { entry: Entry }).entry;
        } catch {
          return undefined;
        }
      }),
    );
  } finally {
    await fh.close();
  }
}

/**
 * Appends to one journal through a handle kept open while the thread is in
 * memory: closing a growing file makes on-access scanners re-read all of it,
 * which would make every append cost O(file).
 */
export class JournalWriter {
  private fh?: fsp.FileHandle;

  constructor(
    readonly file: string,
    private readonly threadId: string,
  ) {}

  /**
   * Writes `text` at `size` (the end of the last complete line), first cutting
   * off any torn tail past it. A new journal starts with its header.
   */
  async append(size: number, text: string): Promise<{ size: number; base: number; headerLen: number }> {
    if (!this.fh) {
      try {
        this.fh = await fsp.open(this.file, "r+");
      } catch {
        this.fh = await fsp.open(this.file, "w+");
      }
      if ((await this.fh.stat()).size !== size) await this.fh.truncate(size);
    }
    let headerLen = 0;
    let out = text;
    if (size === 0) {
      const h = headerLine(this.threadId);
      headerLen = Buffer.byteLength(h);
      out = h + text;
    }
    const bytes = Buffer.from(out, "utf8");
    try {
      await this.fh.write(bytes, 0, bytes.length, size);
    } catch (e) {
      await this.close();
      throw e;
    }
    return { size: size + bytes.length, base: size + headerLen, headerLen };
  }

  async close(): Promise<void> {
    const fh = this.fh;
    this.fh = undefined;
    await fh?.close().catch(() => undefined);
  }
}

/**
 * Rewrites the journal with only the live lines, in order, copied as bytes.
 * Returns the new index. The swap is a rename, so a crash leaves either file whole.
 */
export async function compactJournal(file: string, index: JournalIndex, threadId: string): Promise<JournalIndex> {
  const src = await fsp.readFile(file);
  const header = Buffer.from(headerLine(threadId));
  const parts: Buffer[] = [header];
  const keys = new Map<EntryKey, Loc>();
  let off = header.length;
  for (const [key, loc] of index.keys) {
    parts.push(src.subarray(loc.off, loc.off + loc.len));
    keys.set(key, { off, len: loc.len });
    off += loc.len;
  }
  const tmp = `${file}.compact-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  await fsp.writeFile(tmp, Buffer.concat(parts));
  await fsp.rename(tmp, file);
  return { keys, size: off, live: off, headerLen: header.length, version: JOURNAL_VERSION };
}

/* ================= out-of-line values ================= */

/** Inline data longer than this goes to a blob. */
const INLINE_DATA = 1024;
const INLINE_RAW = 32 * 1024;

/** Hashes of out-of-line values, per (immutable) object, so re-journaling an entry does not re-hash its images. */
const refMemo = new WeakMap<object, BlobRef>();

interface Encoded {
  json: string;
  /** Blobs to write before the line, and every blob the entry references. */
  writes: { ref: BlobRef; data: string }[];
  refs: string[];
}

function refFor(owner: object, data: string, mimeType?: string): BlobRef {
  let ref = refMemo.get(owner);
  if (!ref) {
    const bytes = Buffer.byteLength(data);
    ref = { id: crypto.createHash("sha256").update(data).digest("hex"), bytes, ...(mimeType ? { mimeType } : {}) };
    refMemo.set(owner, ref);
  }
  return ref;
}

/**
 * Serializes an entry, moving image/audio data, binary resources and large
 * raw tool input/output into blobs.
 */
export function encodeEntry(entry: Entry): Encoded {
  const writes: Encoded["writes"] = [];
  const refs: string[] = [];
  const json = JSON.stringify(entry, function (this: unknown, key: string, value: unknown) {
    if (!value || typeof value !== "object") return value;
    const v = value as Record<string, unknown>;
    if ((v.type === "image" || v.type === "audio") && typeof v.data === "string" && v.data.length > INLINE_DATA) {
      const ref = refFor(v, v.data, typeof v.mimeType === "string" ? v.mimeType : undefined);
      writes.push({ ref, data: v.data });
      refs.push(ref.id);
      const { data: _data, ...rest } = v;
      return { ...rest, $data: ref };
    }
    if (v.type === "resource" && typeof v.blob === "string" && v.blob.length > INLINE_DATA) {
      const ref = refFor(v, v.blob);
      writes.push({ ref, data: v.blob });
      refs.push(ref.id);
      const { blob: _blob, ...rest } = v;
      return { ...rest, $blob: ref };
    }
    if (key === "patchRef" && typeof v.id === "string") refs.push(v.id);
    if ((key === "rawInput" || key === "rawOutput") && !("$json" in v)) {
      const s = JSON.stringify(v);
      if (s.length > INLINE_RAW) {
        const ref = refFor(v, s, "application/json");
        writes.push({ ref, data: s });
        refs.push(ref.id);
        return { $json: ref };
      }
    }
    return value;
  });
  return { json, writes, refs };
}

const decoder = new TextDecoder();

/** Puts out-of-line values back. A missing image becomes a text placeholder, as in 0.1.x. */
export async function hydrateEntry(entry: Entry, blobs: BlobStore): Promise<Entry> {
  const jobs: Promise<void>[] = [];
  const visit = (node: unknown, parent?: unknown[], index?: number): void => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => visit(child, node, i));
      return;
    }
    if (!node || typeof node !== "object") return;
    const v = node as Record<string, unknown>;
    if (v.$data && typeof v.$data === "object") {
      const ref = v.$data as BlobRef;
      delete v.$data;
      jobs.push(
        blobs.get(ref).then((b) => {
          if (b) v.data = decoder.decode(b);
          else if (parent && index !== undefined) parent[index] = { type: "text", text: "[Image unavailable]" };
          else v.data = "";
        }),
      );
      return;
    }
    if (v.$blob && typeof v.$blob === "object") {
      const ref = v.$blob as BlobRef;
      delete v.$blob;
      jobs.push(blobs.get(ref).then((b) => void (v.blob = b ? decoder.decode(b) : "")));
      return;
    }
    for (const k of Object.keys(v)) {
      const child = v[k];
      if (child && typeof child === "object" && "$json" in (child as object)) {
        const ref = (child as { $json: BlobRef }).$json;
        jobs.push(
          blobs.get(ref).then((b) => {
            v[k] = b ? (JSON.parse(decoder.decode(b)) as unknown) : null;
          }),
        );
      } else {
        visit(child);
      }
    }
  };
  visit(entry);
  await Promise.all(jobs);
  return entry;
}
