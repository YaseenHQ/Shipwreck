/**
 * Host controller: the facade the VS Code shell talks to. It composes the
 * view hub, the director and host state, and reaches everything else
 * through ports, so it runs against fakes in tests.
 *
 * Phase B skeleton: the session engine is reached through `SessionsPort`, a
 * host-side view of it; Phase C wires the real engine, agents, change
 * tracking and storage behind the same ports.
 */

import type { Clock, Disposable, Entry, HostState, ThreadStorePort, TxOp, ViewMsg } from "../protocol";
import { Director, isAborted } from "./director";
import { HostStateStore, noThreadState, type GlobalState, type ThreadState } from "./hostState";
import { ViewHub, type HubLog, type ViewContext, type ViewEndpoint, type ViewKind } from "./viewHub";

/** What the host needs from the session engine. */
export interface SessionsPort {
  /** Make a thread resident (its tail loaded, its session re-attached lazily). Honors `signal`. */
  open(threadId: string, signal: AbortSignal): Promise<void>;
  /** The newest entries of a resident thread. */
  tail(threadId: string): { entries: Entry[]; hasMore: boolean };
  threadState(threadId: string): ThreadState;
  /** Transcript ops, in order, for every resident thread. */
  onOps(cb: (threadId: string, ops: readonly TxOp[]) => void): Disposable;
  /** Thread slices that changed. */
  onThreadState(cb: <K extends keyof ThreadState>(threadId: string, slice: K, value: ThreadState[K]) => void): Disposable;
  /** Every view message the host does not handle itself; the return value is the `result` data. */
  handle(msg: ViewMsg, from: ViewContext): unknown;
  /** A view now shows `threadId`; send it what lives outside the transcript (terminal output). */
  joined?(viewId: string, threadId: string): void;
}

export interface ControllerDeps {
  sessions: SessionsPort;
  store: Pick<ThreadStorePort, "loadPage" | "getBlob">;
  clock: Clock;
  log?: HubLog;
  state?: HostStateStore;
}

const utf8 = new TextDecoder();

export class HostController implements Disposable {
  readonly hub: ViewHub;
  readonly state: HostStateStore;
  private readonly director = new Director();
  private readonly subs: Disposable[] = [];
  private focused: string | undefined;

  constructor(private readonly deps: ControllerDeps) {
    this.state = deps.state ?? new HostStateStore();
    this.hub = new ViewHub(
      {
        state: (t) => this.fullState(t),
        tail: (t) => deps.sessions.tail(t),
        joined: (viewId, threadId) => deps.sessions.joined?.(viewId, threadId),
      },
      (msg, from) => this.onViewMessage(msg, from),
      deps.clock,
      deps.log,
    );
    this.subs.push(
      this.state.onDidChange((slice, value) => this.hub.patch(slice as never, value as never)),
      deps.sessions.onOps((threadId, ops) => this.hub.ops(threadId, ops)),
      deps.sessions.onThreadState((threadId, slice, value) => this.hub.patch(slice, value as never, threadId)),
    );
  }

  /** The thread the sidebar follows. */
  get focusedThread(): string | undefined {
    return this.focused;
  }

  /** A webview resolved. A sidebar follows the focused thread; a panel stays on `threadId`. */
  attach(endpoint: ViewEndpoint, kind: ViewKind, o?: { threadId?: string; visible?: boolean }): string {
    const threadId = kind === "sidebar" ? this.focused : o?.threadId;
    return this.hub.add(endpoint, { kind, threadId, visible: o?.visible });
  }

  detach(viewId: string): void {
    this.hub.remove(viewId);
  }

  receive(viewId: string, msg: ViewMsg): Promise<void> {
    return this.hub.receive(viewId, msg);
  }

  /**
   * Show a thread in the sidebar. The newest request wins: a superseded one
   * changes nothing, even if its load finishes.
   */
  async focusThread(threadId: string | undefined): Promise<boolean> {
    try {
      await this.director.run(`focus ${threadId ?? "(none)"}`, async (signal) => {
        if (threadId) await this.deps.sessions.open(threadId, signal);
        signal.throwIfAborted();
      });
    } catch (err) {
      if (isAborted(err)) return false;
      throw err;
    }
    this.focused = threadId;
    for (const v of this.hub.list()) if (v.kind === "sidebar") this.hub.bind(v.viewId, threadId);
    this.state.update("threads", { activeThreadId: threadId });
    return true;
  }

  /** Point every sidebar view at `threadId` now; the caller has opened it. */
  setFocus(threadId: string | undefined): void {
    this.focused = threadId;
    for (const v of this.hub.list()) if (v.kind === "sidebar") this.hub.bind(v.viewId, threadId);
  }

  /** Show a thread in a view: a panel rebinds, the sidebar (or no view) refocuses. */
  show(viewId: string | undefined, threadId: string): void {
    if (viewId && this.hub.kindOf(viewId) === "panel") this.hub.bind(viewId, threadId);
    else this.setFocus(threadId);
  }

  dispose(): void {
    this.director.dispose();
    for (const s of this.subs.splice(0)) s.dispose();
    this.hub.dispose();
  }

  private fullState(threadId: string | undefined): HostState {
    const global: GlobalState = this.state.all();
    const thread = threadId ? this.deps.sessions.threadState(threadId) : noThreadState();
    return { ...global, ...thread };
  }

  private async onViewMessage(msg: ViewMsg, from: ViewContext): Promise<unknown> {
    switch (msg.type) {
      case "tx.page": {
        const page = await this.deps.store.loadPage(msg.threadId, msg.beforeKey, msg.limit);
        this.hub.sendTo(from.viewId, { type: "tx.page", threadId: msg.threadId, ...page });
        return undefined;
      }
      case "blob.get": {
        const bytes = await this.deps.store.getBlob(msg.ref);
        if (!bytes) throw new Error(`blob ${msg.ref.id} is not stored`);
        return utf8.decode(bytes);
      }
      default:
        return this.deps.sessions.handle(msg, from);
    }
  }
}
