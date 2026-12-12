/*
 * Small helpers shared by the agent modules: an event emitter that matches
 * the protocol `Event` type, atomic file writes, path containment, PATH
 * lookup and an abortable child process runner.
 *
 * No "vscode" import: these modules run under plain Node in tests and the bench.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Clock, Disposable, Event } from "../protocol";

/* ---------- events ---------- */

export class Emitter<T> {
  private readonly listeners = new Set<(e: T) => void>();
  readonly event: Event<T> = (fn) => {
    this.listeners.add(fn);
    return { dispose: () => void this.listeners.delete(fn) };
  };
  fire(e: T): void {
    for (const fn of [...this.listeners]) fn(e);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => {
    const t = setTimeout(cb, ms);
    t.unref?.();
    return { dispose: () => clearTimeout(t) };
  },
};

/** Calls `fn` once, `ms` after the last `trigger()`. */
export function debounce(fn: () => void, ms: number, clock: Clock = realClock): { trigger(): void } & Disposable {
  let timer: Disposable | undefined;
  return {
    trigger() {
      timer?.dispose();
      timer = clock.setTimeout(() => {
        timer = undefined;
        fn();
      }, ms);
    },
    dispose() {
      timer?.dispose();
      timer = undefined;
    },
  };
}

/** Key/value state that survives restarts; VS Code's `Memento` satisfies it. */
export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

/* ---------- files ---------- */

export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Write to a temp file next to `file`, then rename over it, so readers never see a torn file. */
export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fsp.writeFile(tmp, data);
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/**
 * `rename`, retried on Windows while a scanner or indexer briefly holds a
 * freshly written file (EPERM/EACCES/EBUSY).
 */
export async function renameWithRetry(from: string, to: string, attempts = 12): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const transient = process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
      if (!transient || i >= attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, Math.min(50 * 2 ** i, 500)));
    }
  }
}

export const rmQuiet = (p: string): Promise<void> =>
  fsp.rm(p, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
const norm = (p: string) => (caseInsensitive ? path.resolve(p).toLowerCase() : path.resolve(p));

/** True when `child` is `parent` itself or lies below it (lexically). */
export function within(parent: string, child: string): boolean {
  const rel = path.relative(norm(parent), norm(child));
  return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

export const samePath = (a: string, b: string): boolean => norm(a) === norm(b);

/** True when `child` lies strictly below `parent`. */
export const strictlyWithin = (parent: string, child: string): boolean => within(parent, child) && norm(parent) !== norm(child);

const SAFE_SEGMENT = /^[0-9A-Za-z][\w.+-]*$/;

/** A registry id or version used as a folder name: no separators, no `..`. */
export function isSafeSegment(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && SAFE_SEGMENT.test(value) && !value.includes("..");
}

/* ---------- PATH lookup ---------- */

function envVar(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (process.platform !== "win32") return env[key];
  return Object.entries(env).filter(([k]) => k.toUpperCase() === key).pop()?.[1];
}

/**
 * An executable's absolute path, searched in absolute PATH folders only, so a
 * workspace that ships its own `node.exe` or `tar.exe` is never picked up.
 */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let exts = [""];
  if (process.platform === "win32") {
    const pathext = (envVar(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
    const ext = path.extname(name).toUpperCase();
    if (!ext || !pathext.some((e) => e.toUpperCase() === ext)) exts = pathext;
  }
  for (const dir of (envVar(env, "PATH") ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

/** `%SystemRoot%\System32\<exe>` when it exists (Windows only). */
export function system32(exe: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const file = path.join(process.env.SystemRoot || "C:\\Windows", "System32", exe);
  return fs.existsSync(file) ? file : undefined;
}

/* ---------- child processes ---------- */

export interface RunResult {
  stdout: string;
  stderr: string;
}

const tail = (s: string, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

/**
 * Run a program (never through a shell) and collect its output. Aborting the
 * signal kills it: the whole tree with `taskkill /T /F` on Windows, SIGKILL
 * on POSIX. Rejects on a non-zero exit with the tail of stderr.
 */
export function run(
  command: string,
  args: string[],
  o: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(abortError(o.signal));
    const child = spawn(command, args, {
      cwd: o.cwd,
      env: o.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout = tail(stdout + d, 64_000)));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = tail(stderr + d, 64_000)));
    const onAbort = () => killTree(child.pid, () => child.kill("SIGKILL"));
    o.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => {
      o.signal?.removeEventListener("abort", onAbort);
      reject(e);
    });
    child.on("close", (code, sig) => {
      o.signal?.removeEventListener("abort", onAbort);
      if (o.signal?.aborted) return reject(abortError(o.signal));
      if (code === 0) return resolve({ stdout, stderr });
      const detail = tail((stderr || stdout).trim()) || `exit ${code ?? sig}`;
      reject(new Error(`${path.basename(command)} failed: ${detail}`));
    });
  });
}

function killTree(pid: number | undefined, fallback: () => void): void {
  const taskkill = system32("taskkill.exe");
  if (pid && taskkill) {
    spawn(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      .on("error", fallback)
      .on("close", fallback);
    return;
  }
  fallback();
}

export function abortError(signal: AbortSignal): Error {
  const r: unknown = signal.reason;
  if (r instanceof Error) return r;
  const e = new Error(typeof r === "string" ? r : "The operation was aborted");
  e.name = "AbortError";
  return e;
}

/** Aborts when any input aborts (AbortSignal.any where available). */
export function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal {
  const list = signals.filter((s): s is AbortSignal => !!s);
  return AbortSignal.any(list);
}
