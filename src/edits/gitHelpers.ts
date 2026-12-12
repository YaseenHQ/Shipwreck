/**
 * Git plumbing for change tracking. The hot path (hashing, before-images,
 * reads of objects this extension wrote) runs in-process; git itself runs
 * only as long-lived helpers (`cat-file --batch`, `check-ignore --stdin`) or
 * for rare whole-repository work, so a turn costs no process spawns.
 */
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import * as zlib from "zlib";

export class GitError extends Error {}
export class GitTimeoutError extends GitError {}

/** Environment for git with every inherited repository override removed. */
export function cleanGitEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const k of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
  ]) {
    delete env[k];
  }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: Buffer;
  /** The caller stops waiting after this long; the process keeps running to completion. */
  timeoutMs?: number;
}

/**
 * Runs git commands. A command that outlives its timeout is never killed
 * (killing leaves `index.lock` behind and corrupts the next operation); the
 * caller gets a {@link GitTimeoutError} and `idle()` resolves once it exits.
 */
export class GitRunner {
  private readonly running = new Set<Promise<void>>();

  constructor(readonly bin: () => Promise<string | undefined>) {}

  async run(args: string[], o: RunOptions): Promise<Buffer> {
    const bin = await this.bin();
    if (!bin) throw new GitError("Git is not available");
    const child = cp.spawn(bin, args, { cwd: o.cwd, env: o.env ?? cleanGitEnv(), windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => undefined);
    child.stdin.end(o.input);
    const done = new Promise<Buffer>((resolve, reject) => {
      child.on("error", (e) => reject(new GitError(e.message)));
      child.on("close", (code) => {
        if (code === 0) resolve(Buffer.concat(out));
        else reject(new GitError(`git ${subcommand(args)} failed (${code}): ${Buffer.concat(err).toString("utf8").trim()}`));
      });
    });
    const exited = done.then(
      () => undefined,
      () => undefined,
    );
    this.running.add(exited);
    void exited.then(() => this.running.delete(exited));
    if (!o.timeoutMs) return done;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new GitTimeoutError(`git ${subcommand(args)} is still running after ${o.timeoutMs} ms`)),
        o.timeoutMs,
      );
    });
    try {
      return await Promise.race([done, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves when no command started by this runner is still running. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }
}

function subcommand(args: string[]): string {
  return args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c" && args[i - 1] !== "--git-dir") ?? "";
}

/**
 * Removes a lock file that no live operation owns. Operations on a private
 * store are serialized, so a lock found before one starts was left behind by
 * a killed or crashed process; `minAgeMs` leaves room for another window
 * sharing the store.
 */
export async function clearStaleLock(file: string, minAgeMs = 5_000, now = Date.now()): Promise<boolean> {
  const lock = `${file}.lock`;
  try {
    const st = await fsp.stat(lock);
    if (now - st.mtimeMs < minAgeMs) return false;
    await fsp.rm(lock, { force: true });
    return true;
  } catch {
    return false;
  }
}

/* ================= objects ================= */

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The id git gives these bytes as a blob, with no filters applied. */
export function blobId(bytes: Uint8Array): string {
  return crypto
    .createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

/**
 * The loose-object half of a git object directory, read and written
 * in-process. Objects are stored exactly as given: no clean or smudge
 * filters, no line-ending conversion, so a restore is byte-exact.
 */
export class LooseObjects {
  /** Ids known to exist here, so repeated writes cost one Set lookup. */
  private readonly known = new Set<string>();
  /**
   * Blobs accepted but not yet on disk. Writing a file costs milliseconds on
   * Windows (scanners inspect each new file), so writes happen behind the
   * caller; reads see pending blobs at once.
   */
  private readonly pending = new Map<string, Uint8Array>();
  private writing?: Promise<void>;
  private readonly dirs = new Set<string>();
  private readonly packs: PackIndexes;

  constructor(readonly dir: string) {
    this.packs = new PackIndexes(path.join(dir, "pack"));
  }

  private file(oid: string): string {
    return path.join(this.dir, oid.slice(0, 2), oid.slice(2));
  }

  /** Whether this directory holds the object, loose or packed (maintenance packs them); alternates do not count. */
  has(oid: string): boolean {
    if (this.known.has(oid) || this.pending.has(oid)) return true;
    if (fs.existsSync(this.file(oid)) || this.packs.has(oid)) {
      this.known.add(oid);
      return true;
    }
    return false;
  }

  /** Rereads the pack list now; before answers that decide what is kept (it may otherwise be a second old). */
  refreshPacks(): void {
    this.packs.reload(true);
  }

  /** Stores a blob (written in the background; `flush` waits for it); returns its id. */
  writeBlob(bytes: Uint8Array, oid = blobId(bytes)): Promise<string> {
    if (!this.has(oid)) {
      this.pending.set(oid, bytes);
      this.writing ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drain());
    }
    return Promise.resolve(oid);
  }

  private async drain(): Promise<void> {
    while (this.pending.size) {
      const [oid, bytes] = this.pending.entries().next().value!;
      try {
        await this.writeObject("blob", bytes, oid);
      } catch (e) {
        console.warn("[shipwreck] could not store a file version", e instanceof Error ? e.message : e);
      }
      this.pending.delete(oid);
    }
    this.writing = undefined;
  }

  /** Waits until every accepted blob is on disk. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
  }

  /** A tree of `100644` blob entries, named in order; used to keep blobs reachable from a ref. */
  async writeTree(blobs: string[]): Promise<string> {
    const unique = [...new Set(blobs)].sort();
    if (!unique.length) return EMPTY_TREE;
    // Names are the ids themselves: unique, fixed width, so byte order equals sort order.
    const body = Buffer.concat(unique.map((oid) => Buffer.concat([Buffer.from(`100644 ${oid}\0`), Buffer.from(oid, "hex")])));
    const oid = crypto.createHash("sha1").update(`tree ${body.length}\0`).update(body).digest("hex");
    if (!this.has(oid)) await this.writeObject("tree", body, oid);
    return oid;
  }

  private async writeObject(type: string, body: Uint8Array, oid: string): Promise<void> {
    const file = this.file(oid);
    const dir = path.dirname(file);
    if (!this.dirs.has(dir)) {
      await fsp.mkdir(dir, { recursive: true });
      this.dirs.add(dir);
    }
    const data = zlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]), { level: 1 });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    await fsp.writeFile(tmp, data);
    try {
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      // Another writer won the race with identical content.
      if (!fs.existsSync(file)) throw e;
    }
    this.known.add(oid);
  }

  /** A blob's bytes, or undefined when it is not stored loose here. */
  async readBlob(oid: string): Promise<Buffer | undefined> {
    const queued = this.pending.get(oid);
    if (queued) return Buffer.from(queued);
    let raw: Buffer;
    try {
      raw = zlib.inflateSync(await fsp.readFile(this.file(oid)));
    } catch {
      return undefined;
    }
    const nul = raw.indexOf(0);
    if (nul < 0 || !raw.subarray(0, nul).toString("latin1").startsWith("blob ")) return undefined;
    return raw.subarray(nul + 1);
  }
}

/**
 * Membership in an object directory's packs, read from the `.idx` files
 * (version 2, SHA-1). The list is reloaded when the pack folder changes,
 * checked at most once a second unless the caller needs a fresh answer.
 */
class PackIndexes {
  private stamp = -1;
  private checkedAt = 0;
  private indexes: { fanout: Buffer; ids: Buffer }[] = [];

  constructor(private readonly dir: string) {}

  has(oid: string): boolean {
    this.reload(false);
    if (!this.indexes.length || !/^[0-9a-f]{40}$/.test(oid)) return false;
    const want = Buffer.from(oid, "hex");
    for (const { fanout, ids } of this.indexes) {
      let lo = want[0] ? fanout.readUInt32BE((want[0] - 1) * 4) : 0;
      let hi = fanout.readUInt32BE(want[0] * 4);
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const c = ids.compare(want, 0, 20, mid * 20, mid * 20 + 20);
        if (c === 0) return true;
        if (c < 0) lo = mid + 1;
        else hi = mid;
      }
    }
    return false;
  }

  reload(fresh: boolean): void {
    const now = Date.now();
    if (!fresh && now - this.checkedAt < 1_000) return;
    this.checkedAt = now;
    let mtime: number;
    try {
      mtime = fs.statSync(this.dir).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (mtime === this.stamp) return;
    this.stamp = mtime;
    this.indexes = [];
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith(".idx"));
    } catch {
      return;
    }
    for (const n of names) {
      try {
        const raw = fs.readFileSync(path.join(this.dir, n));
        // Magic "\377tOc", version 2, 256 cumulative counts, then the sorted ids.
        if (raw.length < 8 + 1024 || raw.readUInt32BE(0) !== 0xff744f63 || raw.readUInt32BE(4) !== 2) continue;
        const fanout = raw.subarray(8, 8 + 1024);
        const count = fanout.readUInt32BE(255 * 4);
        if (raw.length < 8 + 1024 + count * 20) continue;
        this.indexes.push({ fanout, ids: raw.subarray(8 + 1024, 8 + 1024 + count * 20) });
      } catch {
        /* being written or removed by a concurrent gc */
      }
    }
  }
}

/* ================= long-lived helpers ================= */

interface Pending<T> {
  resolve(v: T): void;
  reject(e: Error): void;
}

/**
 * One long-lived git process fed line by line. It is started on first use,
 * restarted after it exits, and answers requests strictly in order.
 */
abstract class GitService<Req, Res> {
  private child?: cp.ChildProcessWithoutNullStreams;
  private buf: Buffer = Buffer.alloc(0);
  protected readonly queue: Pending<Res>[] = [];
  private starting?: Promise<cp.ChildProcessWithoutNullStreams>;

  constructor(
    protected readonly bin: () => Promise<string | undefined>,
    protected readonly cwd: string,
    protected readonly env: NodeJS.ProcessEnv,
  ) {}

  protected abstract args(): string[];
  protected abstract encode(req: Req): Buffer;
  /** Consumes one answer from the front of `buf`; returns how many bytes it used, or 0 when incomplete. */
  protected abstract decode(buf: Buffer): { used: number; value: Res } | undefined;

  private async ensure(): Promise<cp.ChildProcessWithoutNullStreams> {
    if (this.child) return this.child;
    this.starting ??= (async () => {
      const bin = await this.bin();
      if (!bin) throw new GitError("Git is not available");
      const child = cp.spawn(bin, this.args(), { cwd: this.cwd, env: this.env, windowsHide: true });
      child.stdout.on("data", (d: Buffer) => this.onData(d));
      child.stderr.on("data", () => undefined);
      child.stdin.on("error", () => undefined);
      const fail = (why: string) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.buf = Buffer.alloc(0);
        for (const p of this.queue.splice(0)) p.reject(new GitError(`git ${this.args()[0]} ${why}`));
      };
      child.on("error", (e) => fail(e.message));
      child.on("exit", (code) => fail(`exited (${code})`));
      this.child = child;
      return child;
    })().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private onData(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.queue.length) {
      const r = this.decode(this.buf);
      if (!r) break;
      this.buf = this.buf.subarray(r.used);
      this.queue.shift()!.resolve(r.value);
    }
  }

  protected async request(req: Req): Promise<Res> {
    const child = await this.ensure();
    return new Promise<Res>((resolve, reject) => {
      this.queue.push({ resolve, reject });
      child.stdin.write(this.encode(req));
    });
  }

  dispose(): void {
    const c = this.child;
    this.child = undefined;
    for (const p of this.queue.splice(0)) p.reject(new GitError("disposed"));
    c?.stdin.end();
  }
}

/** `git cat-file --batch`: raw object bytes (no filters) by id; null when missing. */
export class CatFile extends GitService<string, Buffer | null> {
  protected args(): string[] {
    return ["cat-file", "--batch"];
  }
  protected encode(oid: string): Buffer {
    return Buffer.from(`${oid}\n`);
  }
  protected decode(buf: Buffer): { used: number; value: Buffer | null } | undefined {
    const nl = buf.indexOf(10);
    if (nl < 0) return undefined;
    const header = buf.subarray(0, nl).toString("latin1");
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) return { used: nl + 1, value: null };
    const size = Number(header.split(" ")[2]);
    if (!Number.isFinite(size)) return { used: nl + 1, value: null };
    if (buf.length < nl + 1 + size + 1) return undefined;
    return { used: nl + 1 + size + 1, value: Buffer.from(buf.subarray(nl + 1, nl + 1 + size)) };
  }
  read(oid: string): Promise<Buffer | null> {
    return this.request(oid);
  }
}

/** `git check-ignore --stdin`: whether each path (relative to the work tree) is ignored. */
export class CheckIgnore extends GitService<string, boolean> {
  protected args(): string[] {
    return ["check-ignore", "--stdin", "-z", "-n", "-v"];
  }
  protected encode(rel: string): Buffer {
    return Buffer.from(`${rel}\0`, "utf8");
  }
  protected decode(buf: Buffer): { used: number; value: boolean } | undefined {
    // Four NUL-terminated fields per path: source, line, pattern, path. An empty source means "not ignored".
    let at = 0;
    let source = "";
    let pattern = "";
    for (let f = 0; f < 4; f++) {
      const nul = buf.indexOf(0, at);
      if (nul < 0) return undefined;
      if (f === 0) source = buf.subarray(at, nul).toString("utf8");
      if (f === 2) pattern = buf.subarray(at, nul).toString("utf8");
      at = nul + 1;
    }
    return { used: at, value: source !== "" && !pattern.startsWith("!") };
  }
  async ignored(rels: string[]): Promise<boolean[]> {
    return Promise.all(rels.map((r) => this.request(r.replace(/\\/g, "/"))));
  }
}
