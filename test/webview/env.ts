/* Webview test environment: a fake VS Code webview API and a fresh store per call. */
import { vi } from "vitest";
import type { HostMsg, HostState, SessionSlice } from "../../src/protocol/view";
import type { SessionState } from "../../src/protocol/domain";

export interface Harness {
  store: typeof import("../../webview/store.js");
  /** Messages the view posted to the host. */
  posted: { type: string; [k: string]: unknown }[];
  /** Answer the view's hello with this state (0.2.0 host). */
  init(state?: Partial<HostState>, tx?: Extract<HostMsg, { type: "init" }>["tx"]): void;
}

export const baseState = (): HostState => ({
  connection: { agentId: "a", status: "connected", authMethods: [] },
  agents: { list: [], activeAgentId: "a" },
  threads: { list: [], scope: "workspace", importFromAgents: false, nativeSessions: [] },
  session: null,
  models: [],
  activity: [],
  workspace: null,
  prefs: { values: {}, showCost: false },
  caps: null,
  queue: [],
  background: null,
  editor: { enabled: true },
});

export const session = (state: SessionState): SessionSlice => ({
  threadId: "t",
  sessionId: "s",
  agentId: "a",
  cwd: "/w",
  state,
  configOptions: [],
  commands: [],
  createdAt: 1,
});

export async function loadStore(): Promise<Harness> {
  vi.resetModules();
  const posted: Harness["posted"] = [];
  let saved: unknown;
  (globalThis as Record<string, unknown>).acquireVsCodeApi = () => ({
    postMessage: (m: Harness["posted"][number]) => posted.push(m),
    getState: () => saved,
    setState: (s: unknown) => (saved = s),
  });
  const store = await import("../../webview/store.js");
  const hello = posted.find((m) => m.type === "hello") as { viewId: string } | undefined;
  return {
    store,
    posted,
    init(state = {}, tx) {
      store.handleHostMessage({ type: "init", protocol: 2, viewId: hello!.viewId, seq: 1, state: { ...baseState(), ...state }, tx });
      store.flush();
    },
  };
}
