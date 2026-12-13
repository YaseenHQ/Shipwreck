/**
 * File-change notifications for change tracking. The host backs this with
 * VS Code's `FileSystemWatcher` (which honours `files.watcherExclude`); tests
 * and the bench drive it by hand. Change tracking only needs to know *which*
 * paths changed: contents are hashed when a turn starts or ends.
 */
import type { Disposable } from "../protocol";

export interface WatchSource {
  /**
   * Report every created, changed or deleted path under `root` (absolute).
   * `onOverflow` reports that events were lost, so the folder needs a rescan.
   */
  watch(root: string, onChange: (absPath: string) => void, onOverflow: () => void): Disposable;
}

/** More pending paths than this is a branch switch or a build: a rescan is cheaper than hashing each. */
export const DIRTY_LIMIT = 5_000;

/**
 * The paths changed under one folder since they were last hashed. Past
 * {@link DIRTY_LIMIT} it stops collecting and asks for a rescan instead.
 */
export class DirtySet {
  private paths = new Set<string>();
  private overflowed = false;
  /** When the last path or overflow was reported (ms), so a rescan can wait for a burst to end. */
  lastChangeAt = 0;

  add(absPath: string): void {
    this.lastChangeAt = Date.now();
    if (this.overflowed) return;
    this.paths.add(absPath);
    if (this.paths.size > DIRTY_LIMIT) this.overflow();
  }

  overflow(): void {
    this.lastChangeAt = Date.now();
    this.overflowed = true;
    this.paths.clear();
  }

  get size(): number {
    return this.paths.size;
  }

  get needsRescan(): boolean {
    return this.overflowed;
  }

  /** Hand over the pending paths and start collecting again. */
  drain(): { paths: string[]; rescan: boolean } {
    const out = { paths: [...this.paths], rescan: this.overflowed };
    this.paths = new Set();
    this.overflowed = false;
    return out;
  }
}

/** A source that reports nothing; change tracking then relies on touched paths and rescans. */
export const noWatch: WatchSource = {
  watch: () => ({ dispose: () => undefined }),
};

/** A hand-driven source for tests and the bench. */
export class ManualWatchSource implements WatchSource {
  private readonly subs = new Set<{ root: string; onChange: (p: string) => void; onOverflow: () => void }>();

  watch(root: string, onChange: (absPath: string) => void, onOverflow: () => void): Disposable {
    const sub = { root, onChange, onOverflow };
    this.subs.add(sub);
    return { dispose: () => void this.subs.delete(sub) };
  }

  fire(...absPaths: string[]): void {
    for (const s of this.subs) for (const p of absPaths) s.onChange(p);
  }

  overflow(): void {
    for (const s of this.subs) s.onOverflow();
  }
}
