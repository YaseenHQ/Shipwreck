/**
 * Change records: what each turn changed, per thread, with the blob ids of
 * every file before and after. Capped per thread and deleted with it. The
 * blobs live in the folder stores; refs written by the tracker keep them
 * reachable until the record goes.
 */
import * as crypto from "crypto";
import * as fsp from "fs/promises";
import * as path from "path";
import type { ChangedFile } from "../protocol";

export const RECORDS_PER_THREAD = 200;

export interface FileRecord {
  path: string;
  /** The folder whose store holds the blobs; absent for files outside every folder. */
  root?: string;
  operation: ChangedFile["operation"];
  oldPath?: string;
  /** Records of one move or copy share a group; selecting one selects all. */
  group?: string;
  /** Blob id before the turn; null when the file did not exist. */
  before: string | null;
  /** Blob id at the end of the turn; null when the turn deleted it. */
  after: string | null;
  add: number;
  del: number;
  binary?: boolean;
  attribution: ChangedFile["attribution"];
  state: NonNullable<ChangedFile["state"]>;
  /** The user also edited this file in the editor during the turn. */
  editorEdited?: boolean;
  /** Another session also named this file while the turn ran; Undo refuses it rather than undo that session's edits. */
  concurrent?: boolean;
}

export interface TurnRecord {
  turnId: string;
  sessionId: string;
  ts: number;
  files: FileRecord[];
}

export const safeName = (id: string) => crypto.createHash("sha1").update(id).digest("hex").slice(0, 20);

export class RecordStore {
  private readonly cache = new Map<string, Promise<TurnRecord[]>>();
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(
    private readonly dir: string,
    private readonly cap = RECORDS_PER_THREAD,
  ) {}

  private file(threadId: string): string {
    return path.join(this.dir, `${safeName(threadId)}.json`);
  }

  list(threadId: string): Promise<TurnRecord[]> {
    let p = this.cache.get(threadId);
    if (!p) {
      p = fsp
        .readFile(this.file(threadId), "utf8")
        .then((t) => (JSON.parse(t) as { records: TurnRecord[] }).records)
        .catch(() => [] as TurnRecord[]);
      this.cache.set(threadId, p);
    }
    return p;
  }

  /** Records of the given turns, oldest first. */
  async pick(threadId: string, turnIds: string[]): Promise<TurnRecord[]> {
    await (this.tails.get(threadId) ?? Promise.resolve());
    const want = new Set(turnIds);
    return (await this.list(threadId)).filter((r) => want.has(r.turnId)).sort((a, b) => a.ts - b.ts);
  }

  /** Adds a record; returns the records dropped by the cap. */
  add(threadId: string, rec: TurnRecord): Promise<TurnRecord[]> {
    return this.mutate(threadId, (recs) => {
      recs.push(rec);
      return recs.splice(0, Math.max(0, recs.length - this.cap));
    });
  }

  /** Applies `fn` to the thread's records and persists them. */
  mutate<T>(threadId: string, fn: (recs: TurnRecord[]) => T): Promise<T> {
    const run = async () => {
      const recs = await this.list(threadId);
      const out = fn(recs);
      await this.write(threadId, recs);
      return out;
    };
    const prev = this.tails.get(threadId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.tails.set(threadId, next.catch(() => undefined));
    return next;
  }

  private async write(threadId: string, records: TurnRecord[]): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    const file = this.file(threadId);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    await fsp.writeFile(tmp, JSON.stringify({ v: 1, threadId, records }));
    await fsp.rename(tmp, file);
  }

  /** Forgets the thread's records; returns them so the caller can drop their refs. */
  async deleteThread(threadId: string): Promise<TurnRecord[]> {
    await (this.tails.get(threadId) ?? Promise.resolve());
    const recs = await this.list(threadId);
    this.cache.delete(threadId);
    this.tails.delete(threadId);
    await fsp.rm(this.file(threadId), { force: true });
    return recs;
  }

  async flush(): Promise<void> {
    await Promise.all([...this.tails.values()]);
  }
}
