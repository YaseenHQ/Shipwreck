/**
 * Content-addressed blobs for out-of-line data: diff bodies, images, long
 * tool output. The id is the sha256 of the bytes, so storing the same bytes
 * twice is free and a reference can be checked on read.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import type { BlobRef } from "../protocol";

const ID = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? encoder.encode(data) : data;
}

export function blobRefOf(data: string | Uint8Array, mimeType?: string): BlobRef {
  const bytes = toBytes(data);
  return {
    id: crypto.createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    ...(mimeType ? { mimeType } : {}),
  };
}

export class BlobStore {
  /** Ids known to be on disk. */
  private readonly known = new Set<string>();

  constructor(readonly dir: string) {}

  private file(id: string): string {
    return path.join(this.dir, id.slice(0, 2), id);
  }

  async put(data: string | Uint8Array, mimeType?: string): Promise<BlobRef> {
    const bytes = toBytes(data);
    const ref = blobRefOf(bytes, mimeType);
    await this.write(ref.id, bytes);
    return ref;
  }

  /** Stores bytes whose id the caller already computed. */
  async write(id: string, bytes: Uint8Array): Promise<void> {
    if (this.known.has(id)) return;
    const file = this.file(id);
    if (!fs.existsSync(file)) {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
      await fsp.writeFile(tmp, bytes);
      try {
        await fsp.rename(tmp, file);
      } catch (e) {
        await fsp.rm(tmp, { force: true });
        if (!fs.existsSync(file)) throw e;
      }
    }
    this.known.add(id);
  }

  /** The bytes, or undefined when missing or corrupt. */
  async get(ref: Pick<BlobRef, "id">): Promise<Uint8Array | undefined> {
    if (!ID.test(ref.id)) return undefined;
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(this.file(ref.id));
    } catch {
      return undefined;
    }
    if (crypto.createHash("sha256").update(bytes).digest("hex") !== ref.id) return undefined;
    this.known.add(ref.id);
    return bytes;
  }

  async delete(ids: Iterable<string>): Promise<void> {
    for (const id of ids) {
      if (!ID.test(id)) continue;
      this.known.delete(id);
      await fsp.rm(this.file(id), { force: true });
    }
  }
}
