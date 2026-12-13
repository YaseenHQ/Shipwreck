/**
 * Which changed files a session can be held responsible for. A session
 * touches files through v1 `fs/write_text_file`, tool call locations,
 * structured diff paths, and folders where its terminals run. A turn's
 * changes outside that set are someone else's: another session, the user,
 * a formatter. They are shown as "other changes during this turn" and never
 * reverted by default.
 */
import * as fs from "fs";
import * as path from "path";

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";

/** Comparison key for a file system path on this platform. */
export function pathKey(p: string): string {
  const n = path.normalize(p);
  return caseInsensitive ? n.toLowerCase() : n;
}

/** {@link pathKey} of a path `path.join` built, which is normalized already (saves a pass per file in a scan). */
export function joinedKey(joined: string): string {
  return caseInsensitive ? joined.toLowerCase() : joined;
}

/** Whether `child` is `parent` or inside it (both absolute). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(pathKey(parent), pathKey(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export class TouchedSet {
  private readonly files = new Set<string>();
  /** Absolute paths whose kind is decided at lookup: a folder covers everything inside it. */
  private readonly unresolved = new Set<string>();
  private readonly folders: string[] = [];

  add(paths: Iterable<string>): void {
    for (const p of paths) {
      if (!p || !path.isAbsolute(p)) continue;
      this.files.add(pathKey(p));
      this.unresolved.add(p);
    }
  }

  /** Paths added so far, as given. */
  get size(): number {
    return this.files.size;
  }

  has(absPath: string): boolean {
    if (this.files.has(pathKey(absPath))) return true;
    this.resolveFolders();
    return this.folders.some((f) => isInside(f, absPath));
  }

  private resolveFolders(): void {
    if (!this.unresolved.size) return;
    for (const p of this.unresolved) {
      try {
        if (fs.statSync(p).isDirectory()) this.folders.push(p);
      } catch {
        // Gone: it may have been a folder the session deleted or moved. Nothing can be inside a file, so this is safe.
        this.folders.push(p);
      }
    }
    this.unresolved.clear();
  }
}
