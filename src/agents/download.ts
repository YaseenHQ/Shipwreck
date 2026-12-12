/*
 * Streamed agent download: https only (every redirect hop too), written to a
 * `.part` file with the sha256 computed on the stream, a 60 s idle timeout,
 * an AbortSignal and byte progress. On any failure the partial file is
 * deleted; a checksum mismatch never leaves the file behind.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as https from "node:https";
import * as path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { abortError, anySignal } from "./util";

export interface HttpResponse {
  status: number;
  /** Redirect target, if any. */
  location?: string;
  contentLength?: number;
  body: Readable;
}

/** One GET without following redirects. Injectable for tests. */
export type HttpGet = (url: URL, signal: AbortSignal) => Promise<HttpResponse>;

export const httpsGet: HttpGet = (url, signal) =>
  new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "user-agent": "Shipwreck (VS Code extension)", accept: "*/*" }, signal }, (res) => {
      const len = Number(res.headers["content-length"]);
      resolve({
        status: res.statusCode ?? 0,
        location: res.headers.location,
        contentLength: Number.isFinite(len) ? len : undefined,
        body: res,
      });
    });
    req.on("error", reject);
  });

export interface DownloadOptions {
  url: string;
  /** Folder for the `.part` file (`<agents>/.tmp`). */
  dir: string;
  /** Prefix of the `.part` file name, such as `<id>-<version>`. */
  name: string;
  /** Lower-case hex; when set, a mismatch rejects and deletes the file. */
  sha256?: string;
  signal?: AbortSignal;
  /** No bytes for this long aborts the download (default 60 s). */
  idleMs?: number;
  /** Hard size cap (default 2 GiB). */
  maxBytes?: number;
  onProgress?: (received: number, total?: number) => void;
  get?: HttpGet;
  /** Called with the `.part` path as soon as it is chosen, so the caller can delete it on deactivate. */
  onFile?: (file: string) => void;
}

export interface Downloaded {
  file: string;
  bytes: number;
  sha256: string;
  /** True only when the registry published a digest and it matched. */
  verified: boolean;
}

const MAX_REDIRECTS = 5;

export async function download(o: DownloadOptions): Promise<Downloaded> {
  const get = o.get ?? httpsGet;
  const idleMs = o.idleMs ?? 60_000;
  const maxBytes = o.maxBytes ?? 2 * 1024 ** 3;
  const idle = new AbortController();
  const signal = anySignal([o.signal, idle.signal]);

  // One timer covers connecting, the headers of every hop, and the body.
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new Error(`The download stalled: no data for ${Math.round(idleMs / 1000)} s.`)), idleMs);
  };
  try {
    return await run();
  } finally {
    clearTimeout(timer);
  }

  async function run(): Promise<Downloaded> {
    let url = new URL(o.url);
    let res: HttpResponse | undefined;
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "https:") throw new Error(`Refusing to download over a non-HTTPS URL: ${url.toString()}`);
      if (signal.aborted) throw abortError(signal);
      arm();
      res = await untilAborted(get(url, signal), signal);
      if (res.status >= 300 && res.status < 400 && res.location) {
        res.body.resume();
        if (hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
        url = new URL(res.location, url);
        continue;
      }
      break;
    }
    if (res.status !== 200) {
      res.body.resume();
      throw new Error(`HTTP ${res.status} downloading ${url.toString()}`);
    }
    if (res.contentLength !== undefined && res.contentLength > maxBytes) {
      res.body.destroy();
      throw new Error(`The download is larger than ${maxBytes} bytes.`);
    }

    await fsp.mkdir(o.dir, { recursive: true });
    const file = path.join(o.dir, `${o.name}-${randomBytes(4).toString("hex")}.part`);
    o.onFile?.(file);
    const hash = createHash("sha256");
    let bytes = 0;
    const total = res.contentLength;
    try {
      arm();
      await pipeline(
        res.body,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            arm();
            bytes += chunk.length;
            if (bytes > maxBytes) throw new Error(`The download is larger than ${maxBytes} bytes.`);
            hash.update(chunk);
            o.onProgress?.(bytes, total);
            yield chunk;
          }
        },
        fs.createWriteStream(file),
        { signal },
      );
      const sha256 = hash.digest("hex");
      if (o.sha256 && sha256 !== o.sha256.toLowerCase()) {
        throw new Error(`Checksum mismatch: the registry lists ${o.sha256}, the download is ${sha256}.`);
      }
      return { file, bytes, sha256, verified: !!o.sha256 };
    } catch (e) {
      await fsp.rm(file, { force: true }).catch(() => undefined);
      if (signal.aborted) throw abortError(signal);
      throw e;
    }
  }
}

/** Settles with `p`, or rejects as soon as `signal` aborts (a request that never answers). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
