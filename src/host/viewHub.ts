/**
 * ViewHub: every chat webview (the sidebar view and each editor panel) as a
 * view with an id, bound to one thread.
 *
 * - A view gets nothing until it says `hello`; it then gets one `init`, sent
 *   to it alone, and only deltas afterwards. The one exception: a view
 *   unbound from its thread gets a new `init` with no `tx`.
 * - Transcript ops and slice patches are batched once per frame. Ops go to
 *   the views bound to their thread with a per-thread `rev`; patches are
 *   coalesced per view and slice, each with the view's next `seq`. A
 *   hidden view's patches wait until it is shown again: it then gets only
 *   the latest value of each slice (the full thread list is otherwise
 *   re-posted to every hidden chat on every send).
 * - Visibility is tracked per view, so "is this thread on screen" has one
 *   answer for any number of views.
 * - Every inbound message runs inside one error boundary: a failure is
 *   logged, and a message with a `requestId` always gets exactly one
 *   `result`.
 *
 * No "vscode" import: panels adapt webviews to `ViewEndpoint`.
 */

import type { Clock, Disposable, Entry, HostMsg, HostState, SliceName, TxOp, ViewMsg } from "../protocol";

export const FRAME_MS = 16;

/** Slices that describe the view's bound thread; the rest are the same for every view. */
export const THREAD_SLICES = ["session", "caps", "queue", "background"] as const;
export type ThreadSlice = (typeof THREAD_SLICES)[number];
export type GlobalSlice = Exclude<SliceName, ThreadSlice>;
const isThreadSlice = (s: SliceName): s is ThreadSlice => (THREAD_SLICES as readonly string[]).includes(s);

/** One webview, as the hub sees it. */
export interface ViewEndpoint {
  post(msg: HostMsg): PromiseLike<boolean>;
}

export type ViewKind = "sidebar" | "panel";

/** Where the hub reads current state; the engine and host state are the owners. */
export interface HubSource {
  /** Full state for a view bound to `threadId`. */
  state(threadId: string | undefined): HostState;
  /** The newest entries of a thread, including every op already handed to `ops()`. */
  tail(threadId: string): { entries: Entry[]; hasMore: boolean };
  /** A view now shows `threadId` (after its init or reset): send what lives outside the transcript. */
  joined?(viewId: string, threadId: string): void;
}

export interface ViewContext {
  viewId: string;
  threadId: string | undefined;
}

/** Handles every message the hub does not handle itself; the return value is the `result` data. */
export type ViewHandler = (msg: ViewMsg, from: ViewContext) => unknown;

export interface HubLog {
  warn(message: string, err?: unknown): void;
}

export interface ViewInfo {
  viewId: string;
  kind: ViewKind;
  threadId: string | undefined;
  visible: boolean;
  joined: boolean;
}

interface ViewRec extends ViewInfo {
  endpoint: ViewEndpoint;
  seq: number;
  /** Latest value per slice since the last frame. */
  patches: Map<SliceName, unknown>;
}

export class ViewHub implements Disposable {
  private readonly views = new Map<string, ViewRec>();
  private readonly revs = new Map<string, number>();
  private readonly pendingOps = new Map<string, TxOp[]>();
  private frame: Disposable | undefined;
  private nextId = 0;
  private readonly visibilityListeners = new Set<() => void>();

  constructor(
    private readonly source: HubSource,
    private readonly handler: ViewHandler,
    private readonly clock: Clock,
    private readonly log: HubLog = { warn: () => undefined },
  ) {}

  /* ---------- views ---------- */

  /** Register a webview. Its id goes into the page so its `hello` can name it. */
  add(endpoint: ViewEndpoint, o: { kind: ViewKind; threadId?: string; visible?: boolean }): string {
    const viewId = `view-${++this.nextId}`;
    this.views.set(viewId, {
      viewId,
      kind: o.kind,
      threadId: o.threadId,
      visible: o.visible ?? true,
      joined: false,
      endpoint,
      seq: 0,
      patches: new Map(),
    });
    this.fireVisibility();
    return viewId;
  }

  remove(viewId: string): void {
    if (this.views.delete(viewId)) this.fireVisibility();
  }

  list(): ViewInfo[] {
    return [...this.views.values()].map(({ viewId, kind, threadId, visible, joined }) => ({
      viewId,
      kind,
      threadId,
      visible,
      joined,
    }));
  }

  setVisible(viewId: string, visible: boolean): void {
    const v = this.views.get(viewId);
    if (!v || v.visible === visible) return;
    v.visible = visible;
    if (visible && v.patches.size) this.schedule();
    this.fireVisibility();
  }

  /** Some visible view shows `threadId`. */
  isThreadVisible(threadId: string): boolean {
    for (const v of this.views.values()) if (v.visible && v.threadId === threadId) return true;
    return false;
  }

  anyVisible(): boolean {
    for (const v of this.views.values()) if (v.visible) return true;
    return false;
  }

  onDidChangeVisibility(cb: () => void): Disposable {
    this.visibilityListeners.add(cb);
    return { dispose: () => void this.visibilityListeners.delete(cb) };
  }

  /**
   * Point a view at another thread (the sidebar following focus). A joined
   * view gets that thread's entries and slices. Unbinding (new chat) has no
   * thread to reset to, so the view gets a fresh `init` without `tx`, which
   * clears its transcript.
   */
  bind(viewId: string, threadId: string | undefined): void {
    const v = this.views.get(viewId);
    if (!v || v.threadId === threadId) return;
    // Ops queued for the old thread were meant for it; deliver them first.
    this.flush();
    v.threadId = threadId;
    this.fireVisibility();
    if (!v.joined) return;
    if (!threadId) {
      this.join(v);
      return;
    }
    const state = this.source.state(threadId);
    // A hidden view may still hold the old thread's slices; the new ones replace them.
    for (const slice of THREAD_SLICES) v.patches.delete(slice);
    for (const slice of THREAD_SLICES) this.send(v, this.statePatch(v, slice, state[slice]));
    this.send(v, this.reset(threadId));
    this.source.joined?.(v.viewId, threadId);
  }

  /** One message to every joined view on `threadId`, after what is queued. */
  sendToThread(threadId: string, msg: HostMsg): void {
    let flushed = false;
    for (const v of this.views.values()) {
      if (!v.joined || v.threadId !== threadId) continue;
      if (!flushed) this.flush();
      flushed = true;
      this.send(v, msg);
    }
  }

  /** Kind of a registered view. */
  kindOf(viewId: string): ViewKind | undefined {
    return this.views.get(viewId)?.kind;
  }

  /* ---------- outbound ---------- */

  /** Queue transcript ops for a thread; sent with the next frame. */
  ops(threadId: string, ops: readonly TxOp[]): void {
    if (!ops.length) return;
    let q = this.pendingOps.get(threadId);
    if (!q) this.pendingOps.set(threadId, (q = []));
    for (const op of ops) {
      const last = q[q.length - 1];
      // Streaming text arrives in many small appends; one per part per frame is enough.
      if (op.op === "append" && last?.op === "append" && last.key === op.key && last.part === op.part) {
        q[q.length - 1] = { ...last, text: last.text + op.text };
      } else {
        q.push(op);
      }
    }
    this.schedule();
  }

  /** A slice changed for every view (global slices) or for the views bound to `threadId` (thread slices). */
  patch<K extends GlobalSlice>(slice: K, value: HostState[K]): void;
  patch<K extends ThreadSlice>(slice: K, value: HostState[K], threadId: string): void;
  patch(slice: SliceName, value: unknown, threadId?: string): void {
    const scoped = isThreadSlice(slice);
    for (const v of this.views.values()) {
      if (!v.joined || (scoped && v.threadId !== threadId)) continue;
      v.patches.set(slice, value);
    }
    this.schedule();
  }

  /** One message to one view, after anything already queued for it. */
  sendTo(viewId: string, msg: HostMsg): void {
    const v = this.views.get(viewId);
    if (!v) return;
    this.flush();
    this.send(v, msg);
  }

  /** Deliver everything queued now; patches for hidden views keep waiting. */
  flush(): void {
    this.frame?.dispose();
    this.frame = undefined;
    for (const [threadId, ops] of this.pendingOps) {
      const rev = this.bumpRev(threadId);
      const msg: HostMsg = { type: "tx.ops", threadId, rev, ops };
      for (const v of this.views.values()) if (v.joined && v.threadId === threadId) this.send(v, msg);
    }
    this.pendingOps.clear();
    for (const v of this.views.values()) {
      if (!v.patches.size || !v.visible) continue;
      const patches = [...v.patches];
      v.patches.clear();
      for (const [slice, value] of patches) this.send(v, this.statePatch(v, slice, value));
    }
  }

  /* ---------- inbound ---------- */

  /** A message from a view. Never throws. */
  async receive(viewId: string, msg: ViewMsg): Promise<void> {
    const v = this.views.get(viewId);
    if (!v) return;
    const requestId = "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;
    try {
      switch (msg.type) {
        case "hello":
          this.join(v);
          return;
        case "tx.resync":
          if (v.joined && msg.threadId === v.threadId) {
            // The reset must carry the rev after everything queued, or the next batch looks like a gap.
            this.flush();
            this.send(v, this.reset(msg.threadId));
          }
          return;
        default: {
          const data = await this.handler(msg, { viewId, threadId: v.threadId });
          if (requestId) this.sendTo(viewId, { type: "result", requestId, ok: true, data });
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log.warn(`view message "${msg.type}" failed: ${error}`, err);
      if (requestId) this.sendTo(viewId, { type: "result", requestId, ok: false, error });
    }
  }

  dispose(): void {
    this.frame?.dispose();
    this.frame = undefined;
    this.views.clear();
    this.pendingOps.clear();
    this.visibilityListeners.clear();
  }

  /* ---------- internals ---------- */

  private join(v: ViewRec): void {
    // Queued ops are already in the source's tail; flush them to the other views so nobody gets them twice.
    this.flush();
    v.joined = true;
    v.patches.clear();
    const threadId = v.threadId;
    const tx = threadId ? { threadId, rev: this.revs.get(threadId) ?? 0, ...this.source.tail(threadId) } : undefined;
    this.send(v, {
      type: "init",
      protocol: 2,
      viewId: v.viewId,
      seq: ++v.seq,
      state: this.source.state(threadId),
      ...(tx ? { tx } : {}),
    });
    if (threadId) this.source.joined?.(v.viewId, threadId);
  }

  private reset(threadId: string): HostMsg {
    return { type: "tx.reset", threadId, rev: this.revs.get(threadId) ?? 0, ...this.source.tail(threadId) };
  }

  private statePatch(v: ViewRec, slice: SliceName, value: unknown): HostMsg {
    return { type: "state.patch", seq: ++v.seq, slice, value } as HostMsg;
  }

  private bumpRev(threadId: string): number {
    const rev = (this.revs.get(threadId) ?? 0) + 1;
    this.revs.set(threadId, rev);
    return rev;
  }

  private schedule(): void {
    this.frame ??= this.clock.setTimeout(() => {
      this.frame = undefined;
      this.flush();
    }, FRAME_MS);
  }

  private send(v: ViewRec, msg: HostMsg): void {
    const drop = () => {
      if (this.views.get(v.viewId) === v) this.remove(v.viewId);
    };
    try {
      v.endpoint.post(msg).then(undefined, drop);
    } catch {
      // A disposed webview throws instead of rejecting.
      drop();
    }
  }

  private fireVisibility(): void {
    for (const cb of [...this.visibilityListeners]) cb();
  }
}
