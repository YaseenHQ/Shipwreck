/*
 * A small streaming zip reader, the last resort on Linux machines that have
 * neither `unzip` nor `bsdtar`. Handles stored and deflated entries, keeps
 * the Unix exec bit, refuses zip64, absolute paths, `..` segments and
 * symlinks, and checks each entry's CRC-32 when Node provides `zlib.crc32`.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { within } from "./util";

interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  offset: number;
  mode: number;
}

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

async function readAt(fh: fsp.FileHandle, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

async function entries(fh: fsp.FileHandle): Promise<ZipEntry[]> {
  const { size } = await fh.stat();
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = await readAt(fh, size - tailLen, tailLen);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new Error("The zip archive is damaged (no end record).");
  const count = tail.readUInt16LE(at + 10);
  const cdSize = tail.readUInt32LE(at + 12);
  const cdOffset = tail.readUInt32LE(at + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error("zip64 archives need unzip or bsdtar installed.");
  const cd = await readAt(fh, cdOffset, cdSize);
  const out: ZipEntry[] = [];
  for (let p = 0, i = 0; i < count; i++) {
    if (cd.readUInt32LE(p) !== CEN) throw new Error("The zip archive is damaged (bad directory).");
    const madeBy = cd.readUInt16LE(p + 4) >> 8;
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    out.push({
      method: cd.readUInt16LE(p + 10),
      crc: cd.readUInt32LE(p + 16),
      compressedSize: cd.readUInt32LE(p + 20),
      offset: cd.readUInt32LE(p + 42),
      mode: madeBy === 3 ? cd.readUInt32LE(p + 38) >>> 16 : 0,
      name: cd.subarray(p + 46, p + 46 + nameLen).toString("utf8"),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function safeTarget(dest: string, name: string): string {
  const rel = name.replace(/\\/g, "/");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) {
    throw new Error(`The zip archive has an unsafe path: ${name}`);
  }
  const target = path.resolve(dest, rel);
  if (!within(dest, target)) throw new Error(`The zip archive has an unsafe path: ${name}`);
  return target;
}

export async function unzipFile(file: string, dest: string, signal?: AbortSignal): Promise<void> {
  const fh = await fsp.open(file, "r");
  try {
    for (const e of await entries(fh)) {
      signal?.throwIfAborted();
      const target = safeTarget(dest, e.name);
      if (e.name.endsWith("/")) {
        await fsp.mkdir(target, { recursive: true });
        continue;
      }
      const type = e.mode & 0o170000;
      if (type === 0o120000) continue; // symlink: never followed or created
      if (e.method !== 0 && e.method !== 8) throw new Error(`Unsupported zip compression method ${e.method} (${e.name}).`);
      const local = await readAt(fh, e.offset, 30);
      if (local.readUInt32LE(0) !== LOC) throw new Error("The zip archive is damaged (bad entry).");
      const start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      let crc = 0;
      const crc32 = (zlib as { crc32?: (d: Uint8Array, v?: number) => number }).crc32;
      const check = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          if (crc32) crc = crc32(chunk, crc);
          cb(null, chunk);
        },
      });
      const source =
        e.compressedSize === 0 ? [Buffer.alloc(0)] : fs.createReadStream(file, { start, end: start + e.compressedSize - 1 });
      const out = fs.createWriteStream(target);
      if (e.method === 8) await pipeline(source, zlib.createInflateRaw(), check, out, { signal });
      else await pipeline(source, check, out, { signal });
      if (crc32 && crc >>> 0 !== e.crc >>> 0) throw new Error(`The zip archive is damaged (CRC mismatch in ${e.name}).`);
      if (process.platform !== "win32" && e.mode & 0o111) await fsp.chmod(target, 0o755);
    }
  } finally {
    await fh.close();
  }
}
