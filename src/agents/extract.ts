/*
 * Unpack a downloaded agent into a staging folder, asynchronously.
 *
 * The format comes from the file's first bytes, never from the URL (some
 * registry URLs end in a query string, some targets are raw executables):
 *   1f8b gzip | 425a68 bzip2 | fd377a585a00 xz | "ustar" at 257 plain tar
 *   504b0304 zip | 4d5a (MZ), 7f454c46 (ELF), Mach-O magics: raw executable
 *
 * tar archives: `tar -xf` without `-z` (GNU tar detects compression on read,
 * bsdtar ignores -z). zip: bsdtar on Windows and macOS; on Linux `unzip`,
 * else `bsdtar`, else the small in-process reader in unzip.ts. A raw executable is
 * moved to `basename(cmd)` and made executable.
 */
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { unzipFile } from "./unzip";
import { run, system32, which } from "./util";

export type ArchiveFormat = "tar.gz" | "tar.bz2" | "tar.xz" | "tar" | "zip" | "raw";

const starts = (b: Uint8Array, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);

/** The format of a download from its first 512 bytes, or `undefined` when unknown. */
export function sniffFormat(head: Uint8Array): ArchiveFormat | undefined {
  if (starts(head, 0x1f, 0x8b)) return "tar.gz";
  if (starts(head, 0x42, 0x5a, 0x68)) return "tar.bz2";
  if (starts(head, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)) return "tar.xz";
  if (starts(head, 0x50, 0x4b, 0x03, 0x04) || starts(head, 0x50, 0x4b, 0x05, 0x06)) return "zip";
  if (starts(head, 0x4d, 0x5a) || starts(head, 0x7f, 0x45, 0x4c, 0x46)) return "raw";
  for (const magic of [
    [0xfe, 0xed, 0xfa, 0xce],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
  ]) {
    if (starts(head, ...magic)) return "raw";
  }
  if (head.length >= 262 && Buffer.from(head.subarray(257, 262)).toString("latin1") === "ustar") return "tar";
  return undefined;
}

export async function readHead(file: string, n = 512): Promise<Buffer> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** The system tar: System32's bsdtar on Windows (never a workspace copy), else tar from PATH. */
const findTar = () => system32("tar.exe") ?? which("tar");

export interface ExtractOptions {
  /** The registry's relative `cmd`; a raw executable is stored under its basename. */
  cmd: string;
  signal?: AbortSignal;
}

/** Unpack `file` into `dest` (created). Rejects with a readable message on failure. */
export async function extract(file: string, dest: string, o: ExtractOptions): Promise<ArchiveFormat> {
  const format = sniffFormat(await readHead(file));
  if (!format) throw new Error("The download is not an archive or executable this version can install.");
  await fsp.mkdir(dest, { recursive: true });
  if (format === "raw") {
    const target = path.join(dest, path.basename(o.cmd.replace(/\\/g, "/")));
    await fsp.copyFile(file, target);
    if (process.platform !== "win32") await fsp.chmod(target, 0o755);
    return format;
  }
  if (format === "zip") {
    await unzipWithTools(file, dest, o.signal);
    return format;
  }
  const tar = findTar();
  if (!tar) throw new Error("tar was not found on PATH; it is needed to unpack this agent.");
  await run(tar, ["-xf", file, "-C", dest], { signal: o.signal });
  return format;
}

async function unzipWithTools(file: string, dest: string, signal?: AbortSignal): Promise<void> {
  if (process.platform === "linux") {
    const unzip = which("unzip");
    if (unzip) return void (await run(unzip, ["-q", "-o", file, "-d", dest], { signal }));
    const bsdtar = which("bsdtar");
    if (bsdtar) return void (await run(bsdtar, ["-xf", file, "-C", dest], { signal }));
    return unzipFile(file, dest, signal);
  }
  const tar = findTar();
  if (tar) return void (await run(tar, ["-xf", file, "-C", dest], { signal }));
  return unzipFile(file, dest, signal);
}
