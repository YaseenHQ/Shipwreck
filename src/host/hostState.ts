/**
 * Host state: the slices every view shares (connection, agents, threads,
 * models, activity, workspace, prefs, editor). Thread slices (session, caps,
 * queue, background) belong to the session engine and are read per thread.
 *
 * Setting a slice to an equal-by-reference value is a no-op; anything else
 * notifies once, and the controller turns that into a `state.patch`.
 */

import type { Disposable, HostState } from "../protocol";
import type { GlobalSlice, ThreadSlice } from "./viewHub";

export type GlobalState = Pick<HostState, GlobalSlice>;
export type ThreadState = Pick<HostState, ThreadSlice>;

export function initialGlobalState(): GlobalState {
  return {
    connection: { agentId: null, status: "disconnected", authMethods: [] },
    agents: { list: [], activeAgentId: null },
    threads: { list: [], scope: "workspace", importFromAgents: true, nativeSessions: [] },
    models: [],
    activity: [],
    workspace: null,
    prefs: { values: {}, showCost: false },
    editor: { enabled: true },
  };
}

export const noThreadState = (): ThreadState => ({ session: null, caps: null, queue: [], background: null });

type Listener = <K extends GlobalSlice>(slice: K, value: GlobalState[K]) => void;

export class HostStateStore {
  private state: GlobalState;
  private readonly listeners = new Set<Listener>();

  constructor(initial: GlobalState = initialGlobalState()) {
    this.state = { ...initial };
  }

  get<K extends GlobalSlice>(slice: K): GlobalState[K] {
    return this.state[slice];
  }

  all(): GlobalState {
    return { ...this.state };
  }

  set<K extends GlobalSlice>(slice: K, value: GlobalState[K]): void {
    if (this.state[slice] === value) return;
    this.state = { ...this.state, [slice]: value };
    for (const l of [...this.listeners]) l(slice, value);
  }

  /** Shallow-merge into an object slice. */
  update<K extends Exclude<GlobalSlice, "models" | "activity" | "workspace">>(
    slice: K,
    patch: Partial<GlobalState[K]>,
  ): void {
    this.set(slice, { ...this.state[slice], ...patch });
  }

  onDidChange(l: Listener): Disposable {
    this.listeners.add(l);
    return { dispose: () => void this.listeners.delete(l) };
  }
}
