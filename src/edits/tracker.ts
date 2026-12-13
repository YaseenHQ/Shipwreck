/**
 * Per-turn change tracking, attribution, review and byte-exact Undo/Redo.
 *
 * Cost is O(changed files): each folder keeps a baseline of blob ids; the
 * watcher marks paths dirty; a turn's start and end hash only those paths.
 * When a baseline entry is about to move, every running turn that has not
 * seen that path yet records the old id first (copy on write), so turns of
 * concurrent sessions each keep their own before-images.
 */
import * as crypto from "crypto";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { BlobRef, ChangedFile, ChangeTrackerPort, DiffContent, Fence, RevertResult, ThreadStorePort } from "../protocol";
import { lineStats, patchStats } from "../diffstats";
import { isInside, pathKey, TouchedSet } from "./attribution";
import { blobId, cleanGitEnv, GitError, GitRunner, LooseObjects } from "./gitHelpers";
import { type FileRecord, RecordStore, safeName, type TurnRecord } from "./records";
import { type BeforeChange, MAX_STORED_BYTES, RootStore } from "./rootStore";
import { noWatch, type WatchSource } from "./watcher";

/** Writes restored files. The host writes through the open editor buffer when there is one. */
export interface FileIo {
  /** The file's unsaved content when an editor holds edits not on disk yet; undefined: the disk is current. */
  unsaved?(absPath: string): Promise<Uint8Array | undefined>;
  write(absPath: string, bytes: Uint8Array): Promise<void>;
  remove(absPath: string): Promise<void>;
}

export const diskIo: FileIo = {
  async write(p, bytes) {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, bytes);
  },
  async remove(p) {
    await fsp.rm(p, { force: true });
  },
};

export interface ReviewItem {
  path: string;
  oldPath?: string;
  operation: ChangedFile["operation"];
  binary: boolean;
  /** Bytes before the turns; null when the file did not exist, undefined when no longer stored. */
  before(): Promise<Uint8Array | null | undefined>;
}

/** Opens a multi-file diff; implemented by the host with the diff content store. */
export interface ReviewOpener {
  open(title: string, items: ReviewItem[]): Promise<void>;
}

export interface EditTrackerOptions {
  /** Private storage (folder stores, records). */
  baseDir: string;
  git: () => Promise<string | undefined>;
  watch?: WatchSource;
  /** Where structured diff bodies go; the thread store in production. */
  blobs?: Pick<ThreadStorePort, "putBlob">;
  io?: FileIo;
  review?: ReviewOpener;
  /** Idle maintenance delay after the last turn; 0 disables it. */
  maintenanceDelayMs?: number;
  /** Quiet time after lost events before the background rescan; defaults to {@link OVERFLOW_SETTLE_MS}. */
  overflowSettleMs?: number;
}

interface Captured {
  abs: string;
  /** null: the file did not exist. */
  id: string | null;
}

interface Turn {
  turnId: string;
  sessionId: string;
  stores: RootStore[];
  before: Map<string, Captured>;
  touched: TouchedSet;
  /** Files named by touch/beforeWrite, checked at the end even when no watcher saw them. */
  named: Map<string, string>;
  /**
   * Files another session's running turn named while this turn ran (or had
   * named before it began). Their before and after may hold that session's
   * edits too, so Undo cannot tell the two apart.
   */
  othersNamed: Set<string>;
  /** Keys this turn named other than by reading them: what other chats must treat as possibly written. */
  mayWrite: Set<string>;
  structured: Map<string, { operation: ChangedFile["operation"]; oldPath?: string; binary?: boolean }>;
  editorEdited: Set<string>;
}

/** v1 writes through an open buffer also fire editor change events; they are the agent's for this long. */
const AGENT_WRITE_WINDOW_MS = 3_000;
/** After lost events (a branch switch, a build) the rescan waits this long for the burst to settle. */
const OVERFLOW_SETTLE_MS = 2_000;

export class EditTracker implements ChangeTrackerPort {
  private readonly git: GitRunner;
  private readonly stores: RootStore[] = [];
  private readonly turns = new Map<string, Turn>();
  private readonly threads = new Map<string, string>();
  private readonly records: RecordStore;
  private readonly outside: LooseObjects;
  /** Watcher subscription per store. */
  private readonly watched = new Map<RootStore, { dispose(): void }>();
  /** Stores being created, by root, so concurrent callers share one. */
  private readonly creating = new Map<string, Promise<RootStore | undefined>>();
  private readonly refreshTimers = new Map<RootStore, NodeJS.Timeout>();
  /** Records being saved with their refs. */
  private readonly saving = new Set<Promise<void>>();
  private readonly agentWrites = new Map<string, number>();
  private readonly io: FileIo;
  private maintenanceTimer?: NodeJS.Timeout;

  constructor(private readonly o: EditTrackerOptions) {
    this.git = new GitRunner(o.git);
    this.records = new RecordStore(path.join(o.baseDir, "records"));
    this.outside = new LooseObjects(path.join(o.baseDir, "outside", "objects"));
    this.io = o.io ?? diskIo;
  }

  /* ---------- sessions and folders ---------- */

  /** Files the session's turns are recorded under. Sessions not bound use their own id. */
  bindThread(sessionId: string, threadId: string): void {
    this.threads.set(sessionId, threadId);
  }

  private threadOf(sessionId: string): string {
    return this.threads.get(sessionId) ?? sessionId;
  }

  /** Opens the folders' stores ahead of the first turn (the full scan happens here, not on send). */
  async prepare(roots: string[]): Promise<void> {
    await this.storesFor(roots);
  }

  /**
   * Forces a rescan, after a long time unfocused or lost events. It starts in
   * the background at once, so the next send usually finds it done.
   */
  markStale(root?: string): void {
    for (const s of this.stores) {
      if (root && !isInside(s.root, root) && !isInside(root, s.root)) continue;
      s.dirty.overflow();
      this.refreshSoon(s, 0);
    }
  }

  /**
   * Moves an open store's baseline past pending changes off the send path;
   * copy on write keeps running turns right. It waits until no event came for
   * `settleMs`, so a branch switch or an install is rescanned once, after it.
   */
  private refreshSoon(s: RootStore, settleMs: number): void {
    if (!s.isOpen || this.refreshTimers.has(s)) return;
    const arm = (delayMs: number) => {
      const timer = setTimeout(() => {
        const wait = s.dirty.lastChangeAt + settleMs - Date.now();
        if (wait > 0 && s.dirty.needsRescan) return arm(wait);
        this.refreshTimers.delete(s);
        if (this.stores.includes(s)) void s.refresh(this.cow(s)).catch(() => undefined);
      }, delayMs);
      timer.unref?.();
      this.refreshTimers.set(s, timer);
    };
    arm(settleMs);
  }

  private get settleMs(): number {
    return this.o.overflowSettleMs ?? OVERFLOW_SETTLE_MS;
  }

  private async storesFor(roots: string[]): Promise<RootStore[]> {
    const wanted = [...new Set(roots.filter((r) => r && path.isAbsolute(r)).map((r) => path.resolve(r)))]
      .sort((a, b) => a.length - b.length)
      .filter((r, i, all) => !all.slice(0, i).some((outer) => isInside(outer, r)));
    const found = await Promise.all(wanted.map((r) => this.storeForRoot(r)));
    return [...new Set(found.filter((s): s is RootStore => !!s && this.stores.includes(s)))];
  }

  /**
   * The open store covering `root`. Concurrent callers (prepare, begins of
   * several sessions) share one store: the pending one is registered before
   * the first await.
   */
  private storeForRoot(root: string): Promise<RootStore | undefined> {
    const existing = this.stores.find((s) => isInside(s.root, root));
    if (existing) return this.openStore(existing);
    for (const [r, p] of this.creating) if (isInside(r, root)) return p;
    const p = (async () => {
      if (!(await fsp.stat(root).then((st) => st.isDirectory(), () => false))) return undefined;
      const s = new RootStore(root, path.join(this.o.baseDir, "stores"), this.git);
      this.stores.push(s);
      return this.openStore(s);
    })().finally(() => this.creating.delete(root));
    this.creating.set(root, p);
    return p;
  }

  private async openStore(s: RootStore): Promise<RootStore | undefined> {
    if (!this.watched.has(s)) {
      this.watched.set(
        s,
        (this.o.watch ?? noWatch).watch(
          s.root,
          (p) => {
            s.dirty.add(p);
            // Too many events to hash one by one (a branch switch, an install): rescan once they stop.
            if (s.dirty.needsRescan) this.refreshSoon(s, this.settleMs);
          },
          () => {
            s.dirty.overflow();
            this.refreshSoon(s, this.settleMs);
          },
        ),
      );
    }
    try {
      await s.open();
      return s;
    } catch (e) {
      const i = this.stores.indexOf(s);
      if (i >= 0) {
        console.warn("[shipwreck] change tracking unavailable for", s.root, e instanceof Error ? e.message : e);
        this.stores.splice(i, 1);
        this.watched.get(s)?.dispose();
        this.watched.delete(s);
        s.dispose();
      }
      return undefined;
    }
  }

  private storeFor(abs: string, among: RootStore[] = this.stores): RootStore | undefined {
    let best: RootStore | undefined;
    for (const s of among) if (s.contains(abs) && (!best || s.root.length > best.root.length)) best = s;
    return best;
  }

  /** Copy on write: running turns over `store` that have not seen `key` keep its old id. */
  private cow(store: RootStore): BeforeChange {
    return (key, abs, previous) => {
      for (const t of this.turns.values()) {
        if (t.stores.includes(store) && !t.before.has(key)) t.before.set(key, { abs, id: previous });
      }
    };
  }

  /* ---------- the port ---------- */

  async begin(sessionId: string, roots: string[]): Promise<Fence> {
    const stores = await this.storesFor(roots);
    // Changes made between turns belong to no turn: move the baseline past them first.
    await Promise.all(stores.map((s) => s.refresh(this.cow(s))));
    const turnId = `turn-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    // A running turn of another session may still write the files it named before this one began.
    const othersNamed = new Set<string>();
    for (const o of this.turns.values()) if (o.sessionId !== sessionId) for (const k of o.mayWrite) othersNamed.add(k);
    this.turns.set(sessionId, {
      turnId,
      sessionId,
      stores,
      before: new Map(),
      touched: new TouchedSet(),
      named: new Map(),
      mayWrite: new Set(),
      othersNamed,
      structured: new Map(),
      editorEdited: new Set(),
    });
    return { turnId };
  }

  touch(sessionId: string, paths: string[], readOnly = false): void {
    const t = this.turns.get(sessionId);
    if (!t) return;
    const abs = paths.filter((p) => p && path.isAbsolute(p));
    t.touched.add(abs);
    for (const p of abs) this.name(t, pathKey(p), p, readOnly);
  }

  /** Notes that `t`'s session named a file, and tells the other running turns unless it only read it. */
  private name(t: Turn, key: string, abs: string, readOnly = false): void {
    t.named.set(key, abs);
    if (readOnly) return;
    t.mayWrite.add(key);
    for (const o of this.turns.values()) if (o !== t) o.othersNamed.add(key);
  }

  async beforeWrite(sessionId: string, filePath: string): Promise<void> {
    const t = this.turns.get(sessionId);
    if (!t || !path.isAbsolute(filePath)) return;
    const key = pathKey(filePath);
    this.agentWrites.set(key, Date.now());
    t.touched.add([filePath]);
    this.name(t, key, filePath);
    if (t.before.has(key)) return;
    const store = this.storeFor(filePath, t.stores);
    if (store) {
      // Bring this path's baseline up to date, so whatever changed it earlier in the turn is not this write.
      const now = await store.hashFile(filePath);
      store.set(filePath, now, this.cow(store));
      if (!t.before.has(key)) t.before.set(key, { abs: filePath, id: now?.id ?? null });
    } else {
      t.before.set(key, { abs: filePath, id: await this.hashOutside(filePath) });
    }
  }

  async ingestDiff(sessionId: string, diff: DiffContent): Promise<{ patchRef?: BlobRef; stats: { add: number; del: number } }> {
    const t = this.turns.get(sessionId);
    const paths = diff.changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path]));
    if (diff.v1Text) paths.push(diff.v1Text.path);
    if (t) {
      this.touch(sessionId, paths);
      for (const c of diff.changes) {
        t.structured.set(pathKey(c.path), {
          operation: c.operation,
          ...(c.oldPath ? { oldPath: c.oldPath } : {}),
          ...(c.fileType === "binary" ? { binary: true } : {}),
        });
      }
    }
    let stats = { add: 0, del: 0 };
    let patchRef: BlobRef | undefined;
    if (diff.patch?.text) {
      stats = patchStats(diff.patch.text).total;
      if (this.o.blobs) patchRef = await this.o.blobs.putBlob(diff.patch.text, "text/x-diff");
    } else if (diff.v1Text) {
      stats = lineStats(diff.v1Text.oldText, diff.v1Text.newText);
    }
    return { ...(patchRef ? { patchRef } : {}), stats };
  }

  /** The user typed in an editor; ignored while the agent's own buffer write is in flight. */
  noteEditorEdit(filePath: string): void {
    const key = pathKey(filePath);
    if (this.agentWrites.size > 1000) {
      for (const [k, at] of this.agentWrites) if (Date.now() - at >= AGENT_WRITE_WINDOW_MS) this.agentWrites.delete(k);
    }
    const at = this.agentWrites.get(key);
    if (at !== undefined && Date.now() - at < AGENT_WRITE_WINDOW_MS) return;
    for (const t of this.turns.values()) if (this.storeFor(filePath, t.stores) || t.named.has(key)) t.editorEdited.add(key);
  }

  async finish(sessionId: string, turnId: string): Promise<ChangedFile[]> {
    const t = this.turns.get(sessionId);
    if (!t || t.turnId !== turnId) return [];
    try {
      return await this.finishTurn(t);
    } finally {
      this.turns.delete(sessionId);
      this.scheduleMaintenance();
    }
  }

  private async finishTurn(t: Turn): Promise<ChangedFile[]> {
    // Everything the watcher saw is hashed; copy on write files it into `t.before`.
    const hashed = await Promise.all(t.stores.map((s) => s.refresh(this.cow(s))));
    const seen = (store: RootStore, key: string) => {
      const h = hashed[t.stores.indexOf(store)];
      return h === "all" || h.has(key);
    };
    // Named files the watcher may have missed (excluded folders, outside every folder).
    const newNamed: { abs: string; store: RootStore }[] = [];
    await Promise.all(
      [...t.named].map(async ([key, abs]) => {
        const store = this.storeFor(abs, t.stores);
        if (!store || seen(store, key)) return;
        const now = await store.hashFile(abs);
        const prev = store.baseline.get(key);
        if (!prev && now) newNamed.push({ abs, store });
        else store.set(abs, now, this.cow(store));
      }),
    );
    for (const { abs, store } of newNamed) {
      if ((await store.ignoredSet([abs])).size) continue;
      store.set(abs, await store.hashFile(abs), this.cow(store));
    }

    const files: FileRecord[] = [];
    await Promise.all(
      [...t.before].map(async ([key, cap]) => {
        const store = this.storeFor(cap.abs, t.stores);
        const after = store ? (store.baseline.get(key)?.id ?? null) : await this.hashOutside(cap.abs);
        if (after === cap.id) return;
        const [a, b] = await Promise.all([this.readBlob(store, cap.id), this.readBlob(store, after)]);
        const binary = isBinary(a) || isBinary(b) || !!t.structured.get(key)?.binary;
        const stats = binary || a === undefined || b === undefined ? { add: 0, del: 0 } : lineStats(text(a), text(b));
        files.push({
          path: cap.abs,
          ...(store ? { root: store.root } : {}),
          operation: cap.id === null ? "add" : after === null ? "delete" : "modify",
          before: cap.id,
          after,
          ...stats,
          ...(binary ? { binary: true } : {}),
          attribution: t.touched.has(cap.abs) ? "session" : "other",
          state: "pending",
          ...(t.editorEdited.has(key) ? { editorEdited: true } : {}),
          ...(t.touched.has(cap.abs) && t.othersNamed.has(key) ? { concurrent: true } : {}),
        });
      }),
    );
    files.sort((x, y) => x.path.localeCompare(y.path));
    applyStructured(t, files);
    if (!files.length) return [];
    const rec: TurnRecord = { turnId: t.turnId, sessionId: t.sessionId, ts: Date.now(), files };
    const threadId = this.threadOf(t.sessionId);
    const saving = this.persist(threadId, rec).catch((e) => console.warn("[shipwreck] could not save turn changes", e));
    this.saving.add(saving);
    void saving.then(() => this.saving.delete(saving));
    return toChangedFiles(files);
  }

  /** Queues the record at once (a later Undo sees it), then writes its refs. */
  private async persist(threadId: string, rec: TurnRecord): Promise<void> {
    const added = this.records.add(threadId, rec);
    await this.writeRefs(threadId, rec);
    const dropped = await added;
    if (dropped.length) await this.dropRefs(threadId, dropped);
  }

  /* ---------- review, Undo, Redo, keep ---------- */

  async review(threadId: string, turnIds: string[], filePath?: string): Promise<void> {
    if (!this.o.review) return;
    const files = select(combine(await this.records.pick(threadId, turnIds)), filePath, true);
    if (!files.length) return;
    const items: ReviewItem[] = files
      .filter((f) => !(f.group && f.operation === "delete" && files.some((g) => g.group === f.group && g !== f)))
      .map((f) => ({
        path: f.path,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
        operation: f.operation,
        binary: !!f.binary,
        before: async () => {
          const src = f.operation === "move" || f.operation === "copy" ? sourceOf(files, f) : f;
          if (src.before === null) return null;
          return (await this.readBlob(this.storeByRoot(src.root), src.before)) ?? undefined;
        },
      }));
    await this.o.review.open(items.length === 1 ? `${path.basename(items[0].path)} (agent changes)` : `Agent changes (${items.length} files)`, items);
  }

  async revert(
    threadId: string,
    turnIds: string[],
    o: { path?: string; discardEditorEdits?: boolean } = {},
  ): Promise<RevertResult> {
    return this.restore(threadId, turnIds, "before", o.path, !!o.discardEditorEdits);
  }

  /** Re-applies reverted changes; the same three-way rules as Undo. */
  async redo(threadId: string, turnIds: string[], filePath?: string): Promise<RevertResult> {
    return this.restore(threadId, turnIds, "after", filePath, true);
  }

  async keep(threadId: string, turnIds: string[], filePath?: string): Promise<void> {
    const want = new Set(turnIds);
    const key = filePath ? pathKey(filePath) : undefined;
    await this.records.mutate(threadId, (recs) => {
      for (const r of recs) {
        if (!want.has(r.turnId)) continue;
        for (const f of r.files) if (f.state === "pending" && (!key || pathKey(f.path) === key)) f.state = "kept";
      }
    });
  }

  private async restore(
    threadId: string,
    turnIds: string[],
    to: "before" | "after",
    filePath: string | undefined,
    discardEditorEdits: boolean,
  ): Promise<RevertResult> {
    const all = combine(await this.records.pick(threadId, turnIds));
    const targets = select(all, filePath, false).filter((f) => (to === "before" ? f.state !== "reverted" : f.state === "reverted"));
    if (to === "before" && !discardEditorEdits) {
      const edited = targets.filter((f) => f.editorEdited).map((f) => f.path);
      if (edited.length) return { status: "confirm", editorEdited: edited };
    }
    const reverted: string[] = [];
    const failed: { path: string; error: string }[] = [];
    await Promise.all(
      targets.map(async (f) => {
        try {
          await this.restoreFile(f, to);
          reverted.push(f.path);
        } catch (e) {
          failed.push({ path: f.path, error: e instanceof Error ? e.message : String(e) });
        }
      }),
    );
    const done = new Set(reverted.map(pathKey));
    const want = new Set(turnIds);
    await this.records.mutate(threadId, (recs) => {
      for (const r of recs) {
        if (!want.has(r.turnId)) continue;
        for (const f of r.files) if (done.has(pathKey(f.path))) f.state = to === "before" ? "reverted" : "pending";
      }
    });
    reverted.sort();
    return { status: "done", reverted, failed };
  }

  /**
   * Moves one file from `after` to `before` (or back). When the file changed
   * since, the change is undone with a three-way merge that keeps the later
   * edits, unsaved editor edits included; overlapping edits fail instead of
   * being overwritten.
   */
  private async restoreFile(f: FileRecord, to: "before" | "after"): Promise<void> {
    const target = to === "before" ? f.before : f.after;
    const from = to === "before" ? f.after : f.before;
    const store = this.storeByRoot(f.root);
    const unsaved = await this.io.unsaved?.(f.path);
    const current = unsaved ? blobId(unsaved) : await this.currentId(f.path, store);
    if (current === target) return;
    // The recorded change may hold another chat's edits too: restoring it, even by a merge, would undo theirs.
    if (f.concurrent && to === "before") throw new Error("another chat edited this file during the same turn; undo it by hand");
    let bytes: Uint8Array | null;
    if (current === from) {
      bytes = target === null ? null : await this.mustRead(store, target);
    } else if (current === null || target === null || from === null) {
      throw new Error("the file was changed after the agent's edit");
    } else {
      const ours = unsaved ?? (await this.mustRead(store, current));
      bytes = await this.merge3(ours, await this.mustRead(store, from), await this.mustRead(store, target));
    }
    if (bytes === null) await this.io.remove(f.path);
    else await this.io.write(f.path, bytes);
    if (store) await store.setWritten(f.path, bytes, this.cow(store));
  }

  private async currentId(abs: string, store: RootStore | undefined): Promise<string | null> {
    if (store) return (await store.hashFile(abs))?.id ?? null;
    return this.hashOutside(abs);
  }

  private async mustRead(store: RootStore | undefined, oid: string): Promise<Uint8Array> {
    const b = await this.readBlob(store, oid);
    if (!b) throw new Error("the original content is no longer stored");
    return b;
  }

  /** `git merge-file`: apply base→theirs onto ours. */
  private async merge3(ours: Uint8Array, base: Uint8Array, theirs: Uint8Array): Promise<Uint8Array> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "shipwreck-merge-"));
    try {
      const [o, b, t] = ["ours", "base", "theirs"].map((n) => path.join(dir, n));
      await Promise.all([fsp.writeFile(o, ours), fsp.writeFile(b, base), fsp.writeFile(t, theirs)]);
      try {
        return await this.git.run(["merge-file", "-p", o, b, t], { cwd: dir, env: cleanGitEnv() });
      } catch (e) {
        if (e instanceof GitError) throw new Error("the file was edited after the agent's change in the same places");
        throw e;
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  /* ---------- blobs ---------- */

  private storeByRoot(root: string | undefined): RootStore | undefined {
    if (!root) return undefined;
    const k = pathKey(root);
    let s = this.stores.find((x) => x.key === k);
    if (!s) {
      // A store from an earlier window: readable without a scan.
      s = new RootStore(root, path.join(this.o.baseDir, "stores"), this.git);
      this.stores.push(s);
    }
    return s;
  }

  private async readBlob(store: RootStore | undefined, oid: string | null): Promise<Buffer | null | undefined> {
    if (oid === null) return null;
    const b = store ? await store.read(oid) : await this.outside.readBlob(oid);
    return b ?? undefined;
  }

  private async hashOutside(abs: string): Promise<string | null> {
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(abs);
    } catch {
      return null;
    }
    const id = blobId(bytes);
    if (bytes.length <= MAX_STORED_BYTES) await this.outside.writeBlob(bytes, id);
    return id;
  }

  /* ---------- refs and maintenance ---------- */

  private refName(threadId: string, turnId: string): string {
    return `refs/shipwreck/records/${safeName(threadId)}/${safeName(turnId)}`;
  }

  private refFile(root: string, threadId: string, turnId: string): string {
    return path.join(this.storeByRoot(root)!.gitDir, ...this.refName(threadId, turnId).split("/"));
  }

  /** One ref per record and folder, so maintenance never prunes a before- or after-image still in use. */
  private async writeRefs(threadId: string, rec: TurnRecord): Promise<void> {
    const byRoot = new Map<string, string[]>();
    for (const f of rec.files) {
      if (!f.root) continue;
      const ids = byRoot.get(f.root) ?? [];
      for (const id of [f.before, f.after]) if (id) ids.push(id);
      byRoot.set(f.root, ids);
    }
    for (const [root, ids] of byRoot) {
      const store = this.storeByRoot(root)!;
      store.objects.refreshPacks();
      const tree = await store.objects.writeTree(ids.filter((id) => store.objects.has(id)));
      const file = this.refFile(root, threadId, rec.turnId);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, `${tree}\n`);
    }
  }

  /**
   * Deletes record refs through git: maintenance's `gc` moves refs into
   * `packed-refs`, where removing the loose file would leave them.
   */
  private async dropRefs(threadId: string, recs: TurnRecord[]): Promise<void> {
    const byRoot = new Map<string, Set<string>>();
    for (const rec of recs) {
      for (const f of rec.files) {
        if (!f.root) continue;
        const refs = byRoot.get(f.root) ?? new Set<string>();
        refs.add(this.refName(threadId, rec.turnId));
        byRoot.set(f.root, refs);
      }
    }
    for (const [root, refs] of byRoot) {
      const s = this.storeByRoot(root)!;
      const input = Buffer.from([...refs].map((r) => `delete ${r}\n`).join(""));
      try {
        await this.git.run(["update-ref", "--stdin"], { cwd: s.dir, env: cleanGitEnv({ GIT_DIR: s.gitDir }), input });
      } catch (e) {
        console.warn("[shipwreck] could not drop change records' refs", e instanceof Error ? e.message : e);
      }
    }
  }

  /** Deletes the thread's change records; their blobs go at the next maintenance. */
  async deleteThread(threadId: string): Promise<void> {
    await this.dropRefs(threadId, await this.records.deleteThread(threadId));
    for (const [s, t] of this.threads) if (t === threadId) this.threads.delete(s);
  }

  private scheduleMaintenance(): void {
    const delay = this.o.maintenanceDelayMs ?? 10 * 60_000;
    if (!delay) return;
    if (this.maintenanceTimer) clearTimeout(this.maintenanceTimer);
    this.maintenanceTimer = setTimeout(() => void this.maintain().catch(() => undefined), delay);
    this.maintenanceTimer.unref?.();
  }

  /**
   * Idle housekeeping: keep the baseline reachable, then pack loose objects
   * and prune what no record or baseline references any more.
   */
  async maintain(): Promise<void> {
    if (this.turns.size) return;
    for (const s of this.stores) {
      if (!s.isOpen) continue;
      await s.flush();
      const tree = await s.objects.writeTree(s.storedBaselineIds());
      const ref = path.join(s.gitDir, "refs", "shipwreck", "baseline");
      await fsp.mkdir(path.dirname(ref), { recursive: true });
      await fsp.writeFile(ref, `${tree}\n`);
      await this.git
        .run(["gc", "--quiet", "--prune=2.weeks.ago"], { cwd: s.dir, env: cleanGitEnv({ GIT_DIR: s.gitDir }), timeoutMs: 120_000 })
        .catch(() => undefined);
    }
  }

  /** Waits for records and stored file versions to reach the disk. */
  async flush(): Promise<void> {
    await Promise.all(this.saving);
    await this.records.flush();
    await Promise.all([...this.stores.map((s) => s.flush()), this.outside.flush()]);
  }

  dispose(): void {
    if (this.maintenanceTimer) clearTimeout(this.maintenanceTimer);
    for (const t of this.refreshTimers.values()) clearTimeout(t);
    this.refreshTimers.clear();
    for (const w of this.watched.values()) w.dispose();
    this.watched.clear();
    for (const s of this.stores) s.dispose();
  }
}

/* ---------- helpers ---------- */

function isBinary(b: Uint8Array | null | undefined): boolean {
  if (!b) return false;
  const n = Math.min(b.length, 8000);
  for (let i = 0; i < n; i++) if (b[i] === 0) return true;
  return false;
}

const decoder = new TextDecoder();
function text(b: Uint8Array | null): string {
  return b ? decoder.decode(b) : "";
}

/** Folds the agent's own account of moves and copies into the disk-level records. */
function applyStructured(t: Turn, files: FileRecord[]): void {
  let n = 0;
  for (const f of files) {
    const s = t.structured.get(pathKey(f.path));
    if (!s?.oldPath || (s.operation !== "move" && s.operation !== "copy")) continue;
    const group = `${t.turnId}:${n++}`;
    f.group = group;
    f.operation = s.operation;
    f.oldPath = s.oldPath;
    const src = files.find((g) => pathKey(g.path) === pathKey(s.oldPath!));
    if (src) src.group = group;
  }
}

/** Records of several turns per file: the first before, the last after. Oldest first in. */
function combine(recs: TurnRecord[]): FileRecord[] {
  const byPath = new Map<string, FileRecord>();
  for (const r of recs) {
    for (const f of r.files) {
      const k = pathKey(f.path);
      const first = byPath.get(k);
      if (!first) {
        byPath.set(k, { ...f });
        continue;
      }
      first.after = f.after;
      first.add += f.add;
      first.del += f.del;
      if (f.attribution === "session") first.attribution = "session";
      if (f.editorEdited) first.editorEdited = true;
      if (f.concurrent) first.concurrent = true;
      // Pending wins over kept, kept over reverted: a file is reverted only when every turn's change is.
      const rank = { pending: 2, kept: 1, reverted: 0 } as const;
      if (rank[f.state] > rank[first.state]) first.state = f.state;
      first.operation = first.before === null ? (first.after === null ? "modify" : "add") : first.after === null ? "delete" : first.operation === "add" ? "modify" : first.operation;
    }
  }
  return [...byPath.values()];
}

/** The files an action applies to: one path (plus its move partner), or every file of this session. */
function select(files: FileRecord[], filePath: string | undefined, includeOther: boolean): FileRecord[] {
  if (!filePath) return files.filter((f) => includeOther || f.attribution === "session");
  const k = pathKey(filePath);
  const hit = files.find((f) => pathKey(f.path) === k);
  if (!hit) return [];
  return hit.group ? files.filter((f) => f.group === hit.group) : [hit];
}

function sourceOf(files: FileRecord[], f: FileRecord): FileRecord {
  return (f.oldPath && files.find((g) => pathKey(g.path) === pathKey(f.oldPath!))) || f;
}

/** The `changes` entry view: a move or copy is one row. */
function toChangedFiles(files: FileRecord[]): ChangedFile[] {
  const out: ChangedFile[] = [];
  for (const f of files) {
    if (f.group && f.operation !== "move" && f.operation !== "copy") continue;
    out.push({
      path: f.path,
      operation: f.operation,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      add: f.add,
      del: f.del,
      ...(f.binary ? { binary: true } : {}),
      attribution: f.attribution,
      state: f.state,
    });
  }
  return out;
}
