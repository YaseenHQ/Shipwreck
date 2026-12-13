/**
 * The baseline of one folder: every listed file's blob id, as of the last
 * time it was hashed. The baseline is built by a full scan on first open (a
 * stat cache makes later scans cost one `stat` per file), then kept current
 * by hashing only the paths the watcher reports.
 *
 * Objects live in a private git directory per folder. Inside a repository it
 * borrows the repository's objects through `alternates`, so files that match
 * the index cost no storage; nothing in the user's repository is written.
 * Hashing never applies clean/smudge filters or line-ending conversion, so
 * before-images are byte-exact.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { isInside, joinedKey, pathKey } from "./attribution";
import { blobId, CatFile, CheckIgnore, cleanGitEnv, GitRunner, LooseObjects } from "./gitHelpers";
import { DIRTY_LIMIT, DirtySet } from "./watcher";

/** Files larger than this are tracked by id only; their contents are not kept for Undo. */
export const MAX_STORED_BYTES = 8 * 1024 * 1024;
const SCAN_CONCURRENCY = 32;
const STAT_BATCH = 250;
const STAT_CACHE_VERSION = 2;
/** A file modified this close to a check may have changed again within the same mtime tick. */
const RACY_MS = 2000;

/** Never worth tracking in a folder that is not a Git repository. */
const SHADOW_EXCLUDES = [
  ".git/", "node_modules/", ".venv/", "venv/", "__pycache__/", ".tox/", "target/", "dist/", "build/",
  "out/", ".next/", ".nuxt/", ".gradle/", ".idea/", ".vs/", "bin/", "obj/", "*.log", ".DS_Store",
];

export interface FileState {
  abs: string;
  /** Blob id of the raw bytes. */
  id: string;
  size: number;
  mtimeMs: number;
}

/** Called before a baseline entry changes, with its blob id until now (null: the file was not there). */
export type BeforeChange = (key: string, abs: string, previous: string | null) => void;

export class RootStore {
  readonly key: string;
  readonly dir: string;
  readonly gitDir: string;
  readonly objects: LooseObjects;
  /** Change only through `put` and `drop`, which keep `folderFiles` in step. */
  readonly baseline = new Map<string, FileState>();
  /** Baseline files per folder below the root, so a reported path can be told to have been a folder. */
  private readonly folderFiles = new Map<string, number>();
  readonly dirty = new DirtySet();
  /** Blob ids present in the user's repository index, so already stored there. */
  private indexIds = new Set<string>();
  private repo?: { top: string; gitDir: string; objects: string };
  private cat?: CatFile;
  private ignore?: CheckIgnore;
  private opened?: Promise<void>;
  private initialized?: Promise<void>;
  /** Serializes scans and dirty refreshes of this folder. */
  private tail: Promise<unknown> = Promise.resolve();
  lastScanMs = 0;
  /** Files the last full scan had to read and hash (the rest matched the stat cache). */
  lastScanHashed = 0;

  constructor(
    readonly root: string,
    baseDir: string,
    private readonly git: GitRunner,
  ) {
    this.key = pathKey(root);
    this.dir = path.join(baseDir, crypto.createHash("sha1").update(this.key).digest("hex").slice(0, 16));
    this.gitDir = path.join(this.dir, "git");
    this.objects = new LooseObjects(path.join(this.gitDir, "objects"));
  }

  contains(abs: string): boolean {
    if (!isInside(this.root, abs)) return false;
    const rel = path.relative(this.root, abs);
    return !rel.split(/[\\/]/).includes(".git");
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Prepares the private store; enough to read blobs of earlier turns. */
  ensureInit(): Promise<void> {
    this.initialized ??= this.init();
    return this.initialized;
  }

  /** Opens the store and builds the baseline once. */
  open(): Promise<void> {
    this.opened ??= this.serial(async () => {
      await this.ensureInit();
      await this.scanNow(() => undefined);
    });
    return this.opened;
  }

  get isOpen(): boolean {
    return this.opened !== undefined;
  }

  private async init(): Promise<void> {
    try {
      const out = (await this.git.run(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-path", "objects"], { cwd: this.root }))
        .toString("utf8")
        .split(/\r?\n/);
      if (out[0] && out[1] && out[2]) {
        this.repo = { top: path.normalize(out[0]), gitDir: path.normalize(out[1]), objects: path.resolve(this.root, out[2]) };
      }
    } catch {
      /* not a repository */
    }
    if (!fs.existsSync(path.join(this.gitDir, "HEAD"))) {
      await fsp.mkdir(this.dir, { recursive: true });
      await this.git.run(["init", "--quiet", "--bare", this.gitDir], { cwd: this.dir });
      // Not bare, so the folder-outside-a-repository case can list files with GIT_WORK_TREE.
      await this.git.run(["--git-dir", this.gitDir, "config", "core.bare", "false"], { cwd: this.dir });
      await fsp.mkdir(path.join(this.gitDir, "info"), { recursive: true });
      await fsp.writeFile(path.join(this.gitDir, "info", "exclude"), `${SHADOW_EXCLUDES.join("\n")}\n`);
    }
    const alternates = this.repo ? [this.repo.objects, ...(await readAlternates(this.repo.objects))] : [];
    await fsp.mkdir(path.join(this.gitDir, "objects", "info"), { recursive: true });
    await fsp.writeFile(path.join(this.gitDir, "objects", "info", "alternates"), alternates.map((a) => `${a}\n`).join(""));
    this.cat = new CatFile(this.git.bin, this.dir, cleanGitEnv({ GIT_DIR: this.gitDir }));
    this.ignore = new CheckIgnore(
      this.git.bin,
      this.root,
      this.repo
        ? cleanGitEnv({ GIT_FLUSH: "1" })
        : cleanGitEnv({ GIT_FLUSH: "1", GIT_DIR: this.gitDir, GIT_WORK_TREE: this.root }),
    );
  }

  /** Env for commands that list the folder's files with the right ignore rules. */
  private listEnv(): NodeJS.ProcessEnv {
    return this.repo ? cleanGitEnv() : cleanGitEnv({ GIT_DIR: this.gitDir, GIT_WORK_TREE: this.root });
  }

  /** Full rescan: after a watcher overflow, or a long time unfocused. Stat-cached. */
  rescan(onBefore: BeforeChange): Promise<void> {
    return this.serial(() => this.scanNow(onBefore));
  }

  private async scanNow(onBefore: BeforeChange): Promise<void> {
    const started = Date.now();
    this.dirty.drain();
    const env = this.listEnv();
    const rels = new Set<string>();
    const indexIds = new Set<string>();
    /** Tracked files git's own stat check calls unchanged: path to index blob id. */
    const clean = new Map<string, string>();
    const list0 = (args: string[]) =>
      this.git.run(["-c", "core.quotepath=false", "ls-files", ...args, "-z"], { cwd: this.root, env }).then((b) => b.toString("utf8").split("\0"));
    const [staged, modified, others, cache] = await Promise.all([
      this.repo ? list0(["-s", "-v"]) : [],
      this.repo ? list0(["-m"]) : [],
      list0(["-o", "--exclude-standard"]),
      this.loadStatCache(),
    ]);
    const changed = new Set(modified);
    for (const rec of staged) {
      // "H" is a plain tracked file; lower case (assume unchanged) and "S" (skip worktree) hide edits from git.
      const m = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(rec);
      if (!m || m[2] === "160000" || m[2] === "120000") continue;
      indexIds.add(m[3]);
      rels.add(m[5]);
      if (m[1] === "H" && m[4] === "0" && !changed.has(m[5]) && !cache.has(m[5])) clean.set(m[5], m[3]);
    }
    for (const r of others) if (r) rels.add(r);
    this.indexIds = indexIds;
    const blobSizes = await this.blobSizes(new Set(clean.values()));
    const next = new Map<string, FileState>();
    const toHash: [string, fs.Stats][] = [];
    let fromCache = 0;
    // Stats run in small synchronous batches: per-call async overhead made this
    // phase about 20 times slower, and a batch blocks for around a millisecond.
    const list = [...rels];
    for (let b = 0; b < list.length; b += STAT_BATCH) {
      if (b > 0) await new Promise<void>((r) => setImmediate(r));
      for (const rel of list.slice(b, b + STAT_BATCH)) {
        const abs = path.join(this.root, rel);
        let st: fs.Stats | undefined;
        try {
          st = fs.lstatSync(abs, { throwIfNoEntry: false });
        } catch {
          /* unreadable: skipped like a missing file */
        }
        if (!st?.isFile()) continue;
        const c = cache.get(rel);
        if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) {
          next.set(joinedKey(abs), { abs, id: c.id, size: st.size, mtimeMs: st.mtimeMs });
          fromCache++;
          continue;
        }
        // Git says the file matches its index entry; the size check rules out line-ending and filter conversions.
        // The verdict is from before `ls-files` ran: a file modified since (an agent writing while
        // a rescan runs) may have changed after git looked, so it is read instead.
        const id = clean.get(rel);
        if (id !== undefined && blobSizes.get(id) === st.size && st.mtimeMs < started - RACY_MS) {
          next.set(joinedKey(abs), { abs, id, size: st.size, mtimeMs: st.mtimeMs });
          continue;
        }
        toHash.push([abs, st]);
      }
    }
    const hashed = toHash.length;
    let i = 0;
    const worker = async () => {
      while (i < toHash.length) {
        const [abs, st] = toHash[i++];
        const s = await this.hashFile(abs, st);
        if (s) next.set(joinedKey(abs), s);
      }
    };
    await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));

    for (const [k, prev] of this.baseline) {
      const now = next.get(k);
      if (!now || now.id !== prev.id) onBefore(k, prev.abs, prev.id);
    }
    for (const [k, now] of next) if (!this.baseline.has(k)) onBefore(k, now.abs, null);
    this.baseline.clear();
    this.folderFiles.clear();
    for (const [k, v] of next) this.put(k, v);
    this.lastScanMs = Date.now() - started;
    this.lastScanHashed = hashed;
    // Every file matched the cache and none went away: the cache on disk is still exact.
    if (fromCache !== next.size || cache.size !== next.size) await this.saveStatCache(started).catch(() => undefined);
  }

  /**
   * Hashes the paths the watcher reported since the last call and moves the
   * baseline to their current content. New files that git ignores stay out.
   */
  refresh(onBefore: BeforeChange): Promise<Set<string> | "all"> {
    return this.serial(async () => {
      const { paths, rescan } = this.dirty.drain();
      if (rescan) {
        await this.scanNow(onBefore);
        return "all" as const;
      }
      const files = await this.expandFolders(paths.filter((p) => this.contains(p)));
      if (files === "rescan") {
        await this.scanNow(onBefore);
        return "all" as const;
      }
      const fresh: { k: string; abs: string; state: FileState | null }[] = [];
      await Promise.all(
        files.map(async ({ abs, k, st }) => {
          const prev = this.baseline.get(k);
          // Same size and mtime as when it was last hashed: an event for our own write, or a touch.
          if (st && prev && st.isFile() && st.size === prev.size && st.mtimeMs === prev.mtimeMs) return;
          fresh.push({ k, abs, state: st ? await this.hashFile(abs, st) : null });
        }),
      );
      const unknown = fresh.filter((f) => f.state && !this.baseline.has(f.k));
      const ignored = await this.ignoredSet(unknown.map((f) => f.abs));
      for (const f of fresh) {
        const prev = this.baseline.get(f.k);
        if (!f.state) {
          if (prev) {
            onBefore(f.k, f.abs, prev.id);
            this.drop(f.k);
          }
          continue;
        }
        if (!prev && ignored.has(f.k)) continue;
        if (prev?.id !== f.state.id) onBefore(f.k, f.abs, prev?.id ?? null);
        this.put(f.k, f.state);
      }
      return new Set(fresh.map((f) => f.k));
    });
  }

  /**
   * The files behind the reported paths. A deleted folder is reported as the
   * folder alone (and a rename on Windows as a delete plus a create), so a
   * folder stands for every baseline file under it plus the files git lists
   * there now.
   */
  private async expandFolders(paths: string[]): Promise<{ abs: string; k: string; st?: fs.Stats }[] | "rescan"> {
    const out = new Map<string, { abs: string; k: string; st?: fs.Stats }>();
    const folders = new Set<string>();
    const present: string[] = [];
    await Promise.all(
      paths.map(async (abs) => {
        const k = pathKey(abs);
        const st = await fsp.lstat(abs).catch(() => undefined);
        if (st?.isDirectory()) {
          if (this.holdsFiles(k)) folders.add(k);
          present.push(abs);
          return;
        }
        // Gone, and a folder of baseline files.
        if (!st && !this.baseline.has(k) && this.holdsFiles(k)) folders.add(k);
        out.set(k, { abs, k, st });
      }),
    );
    if (!folders.size && !present.length) return [...out.values()];
    const added: string[] = [];
    const add = (abs: string) => {
      const k = pathKey(abs);
      if (!out.has(k)) {
        out.set(k, { abs, k });
        added.push(k);
      }
    };
    if (folders.size) {
      const prefixes = [...folders].map((f) => (f.endsWith(path.sep) ? f : f + path.sep));
      for (const [k, s] of this.baseline) if (prefixes.some((p) => k.startsWith(p))) add(s.abs);
    }
    if (present.length) for (const rel of await this.listFiles(present)) add(path.join(this.root, rel));
    if (out.size > DIRTY_LIMIT) return "rescan";
    await Promise.all(
      added.map(async (k) => {
        const f = out.get(k)!;
        f.st = await fsp.lstat(f.abs).catch(() => undefined);
      }),
    );
    return [...out.values()];
  }

  /** Tracked and untracked, not ignored, files under the given folders, relative to the root. */
  private async listFiles(dirs: string[]): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < dirs.length; i += 100) {
      const specs = dirs.slice(i, i + 100).map((d) => path.relative(this.root, d).split(path.sep).join("/"));
      const listed = await this.git
        .run(["--literal-pathspecs", "-c", "core.quotepath=false", "ls-files", "-c", "-o", "--exclude-standard", "-z", "--", ...specs], {
          cwd: this.root,
          env: this.listEnv(),
        })
        .catch(() => Buffer.alloc(0));
      for (const r of listed.toString("utf8").split("\0")) if (r && !r.endsWith("/")) out.push(r);
    }
    return out;
  }

  /** Records bytes this process just wrote (Undo, Redo) without reading them back. */
  async setWritten(abs: string, bytes: Uint8Array | null, onBefore: BeforeChange): Promise<void> {
    if (!bytes) return this.set(abs, null, onBefore);
    const id = blobId(bytes);
    if (!this.indexIds.has(id) && bytes.length <= MAX_STORED_BYTES) await this.objects.writeBlob(bytes, id);
    const st = await fsp.lstat(abs).catch(() => undefined);
    this.set(abs, { abs, id, size: bytes.length, mtimeMs: st?.mtimeMs ?? 0 }, onBefore);
  }

  /** Sets a baseline entry to a state computed by the caller (end of turn, Undo). */
  set(abs: string, state: FileState | null, onBefore: BeforeChange): void {
    const k = pathKey(abs);
    const prev = this.baseline.get(k);
    if ((prev?.id ?? null) === (state?.id ?? null)) {
      if (state) this.put(k, state);
      return;
    }
    onBefore(k, abs, prev?.id ?? null);
    if (state) this.put(k, state);
    else this.drop(k);
  }

  private put(k: string, state: FileState): void {
    if (!this.baseline.has(k)) this.countFolders(k, 1);
    this.baseline.set(k, state);
  }

  private drop(k: string): void {
    if (this.baseline.delete(k)) this.countFolders(k, -1);
  }

  private countFolders(k: string, by: 1 | -1): void {
    for (let d = path.dirname(k); d.length > this.key.length && d !== path.dirname(d); d = path.dirname(d)) {
      const n = (this.folderFiles.get(d) ?? 0) + by;
      if (n > 0) this.folderFiles.set(d, n);
      else this.folderFiles.delete(d);
    }
  }

  /** Whether the baseline has files under this folder key. */
  private holdsFiles(k: string): boolean {
    return k === this.key || this.folderFiles.has(k);
  }

  /** Reads, hashes and stores a file; null when it is missing or not a regular file. */
  async hashFile(abs: string, stat?: fs.Stats): Promise<FileState | null> {
    let bytes: Buffer;
    let st: fs.Stats;
    try {
      st = stat ?? (await fsp.lstat(abs));
      if (!st.isFile()) return null;
      bytes = await fsp.readFile(abs);
    } catch {
      return null;
    }
    const id = blobId(bytes);
    if (!this.indexIds.has(id) && bytes.length <= MAX_STORED_BYTES) await this.objects.writeBlob(bytes, id);
    return { abs, id, size: bytes.length, mtimeMs: st.mtimeMs };
  }

  /** Sizes of repository blobs by id; ids git cannot find are left out. */
  private async blobSizes(ids: Set<string>): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!this.repo || ids.size === 0) return out;
    try {
      const res = await this.git.run(["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
        cwd: this.root,
        env: cleanGitEnv({ GIT_NO_LAZY_FETCH: "1" }),
        input: Buffer.from([...ids].join("\n") + "\n"),
      });
      for (const line of res.toString("utf8").split("\n")) {
        const m = /^([0-9a-f]+) (\d+)$/.exec(line);
        if (m) out.set(m[1], Number(m[2]));
      }
    } catch {
      /* every file is hashed instead */
    }
    return out;
  }

  /** A blob's raw bytes from this store or the repository it borrows from; null when gone. */
  async read(oid: string): Promise<Buffer | null> {
    const loose = await this.objects.readBlob(oid);
    if (loose) return loose;
    await this.ensureInit().catch(() => undefined);
    if (!this.cat) return null;
    try {
      return await this.cat.read(oid);
    } catch {
      return null;
    }
  }

  /** The keys of the given absolute paths that git ignores. */
  async ignoredSet(abs: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!abs.length || !this.ignore) return out;
    try {
      const flags = await this.ignore.ignored(abs.map((a) => path.relative(this.root, a)));
      abs.forEach((a, i) => flags[i] && out.add(pathKey(a)));
    } catch {
      /* unknown: keep them */
    }
    return out;
  }

  /** Blob ids this store wrote that only the baseline references (kept reachable by maintenance). */
  storedBaselineIds(): string[] {
    const ids: string[] = [];
    this.objects.refreshPacks();
    for (const s of this.baseline.values()) if (!this.indexIds.has(s.id) && this.objects.has(s.id)) ids.push(s.id);
    return ids;
  }

  private statCacheFile(): string {
    return path.join(this.dir, "stat-cache.json");
  }

  private async loadStatCache(): Promise<Map<string, { size: number; mtimeMs: number; id: string }>> {
    const out = new Map<string, { size: number; mtimeMs: number; id: string }>();
    try {
      const raw = JSON.parse(await fsp.readFile(this.statCacheFile(), "utf8")) as {
        v: number;
        root: string;
        files: [string, number, number, string][];
      };
      if (raw.v !== STAT_CACHE_VERSION || raw.root !== this.key) return out;
      for (const [rel, size, mtimeMs, id] of raw.files) out.set(rel, { size, mtimeMs, id });
    } catch {
      /* none yet */
    }
    return out;
  }

  /** Files modified within two seconds of the scan are left out: their mtime cannot prove them unchanged. */
  private async saveStatCache(scanStarted: number): Promise<void> {
    const files: [string, number, number, string][] = [];
    const prefix = this.root.endsWith(path.sep) ? this.root.length : this.root.length + 1;
    for (const s of this.baseline.values()) {
      if (s.mtimeMs >= scanStarted - RACY_MS) continue;
      // Keyed like `git ls-files` prints paths, which the scan looks them up by. Baseline paths are
      // `path.join(root, rel)`, so the relative path is a slice (path.relative cost a third of the save).
      const rel = s.abs.startsWith(this.root) ? s.abs.slice(prefix) : path.relative(this.root, s.abs);
      files.push([path.sep === "/" ? rel : rel.split(path.sep).join("/"), s.size, s.mtimeMs, s.id]);
    }
    const tmp = `${this.statCacheFile()}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, JSON.stringify({ v: STAT_CACHE_VERSION, root: this.key, files }));
    await fsp.rename(tmp, this.statCacheFile());
  }

  /** Waits for background object writes. */
  flush(): Promise<void> {
    return this.objects.flush();
  }

  dispose(): void {
    this.cat?.dispose();
    this.ignore?.dispose();
  }
}

async function readAlternates(objects: string): Promise<string[]> {
  try {
    const text = await fsp.readFile(path.join(objects, "info", "alternates"), "utf8");
    return text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => path.resolve(objects, l));
  } catch {
    return [];
  }
}
