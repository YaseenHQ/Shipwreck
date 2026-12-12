/**
 * What the workbench needs from the host, and small helpers it shares with
 * the thread library. No "vscode" import.
 */

import type { ThreadMeta } from "../types";
import type { AgentClient, Clock, ConnectionSlice, Disposable, McpServerSpec } from "../protocol";
import type { SessionRegistry } from "../engine/sessions";
import type { HostStateStore } from "./hostState";

/** Entries a view gets on join; older ones come by `tx.page`. */
export const VIEW_TAIL = 50;

export interface WorkbenchUi {
  toast(level: "info" | "warning" | "error", text: string): void;
  /** Modal question; resolves with the button picked. */
  confirm(text: string, ...buttons: string[]): Promise<string | undefined>;
}

export interface AgentStarter {
  /** The agent's client, starting it if needed (the pool). */
  acquire(agentId: string): Promise<AgentClient>;
  /** Keep the agent alive while a thread works or waits for the user. */
  retain(agentId: string, reason: string): Disposable;
  /** Display name. */
  name(agentId: string): string;
  /** The agent is installed (or configured) and can be started. */
  available(agentId: string): boolean;
  /** Agent version, for the profile cache key. */
  version(agentId: string): string | undefined;
  /** Sign in through a terminal method: runs the agent's login command; true on success. */
  terminalLogin(agentId: string, methodId: string): Promise<boolean>;
}

export interface WorkbenchDeps {
  registry: SessionRegistry;
  agents: AgentStarter;
  store: {
    listMeta(): ThreadMeta[];
    getMeta(id: string): ThreadMeta | undefined;
    putMeta(meta: ThreadMeta): void;
    updateMeta(id: string, patch: Partial<ThreadMeta>): void;
    deleteThread(id: string): Promise<void>;
    flush(): Promise<void>;
    pin?(id: string): void;
    unpin?(id: string): void;
  };
  state: HostStateStore;
  ui: WorkbenchUi;
  clock: Clock;
  /** MCP servers for a session: the IDE server plus the user's own. */
  mcpServers(client: AgentClient, key: string): Promise<McpServerSpec[]>;
  /** Folders sessions run in: the first is the cwd. */
  roots(): string[];
  /** Map a session to its thread for change records. */
  bindChanges?(sessionId: string, threadId: string): void;
  /** Writes the thread's full transcript for a handoff; returns its URI. */
  writeTranscript(threadId: string, markdown: string): Promise<string>;
  /** Persisted picks (last agent). */
  memory: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
  /** The `shipwreck.defaultAgent` setting as an agent id: used until the user picks one. */
  defaultAgent?(): string | undefined;
  /** Point a view at a thread: the sidebar refocuses; a panel rebinds. */
  show(viewId: string | undefined, threadId: string, o: { draft: boolean }): void;
  /** The thread the sidebar shows. */
  focused(): string | undefined;
  /** `shipwreck.threads.carryContext`: hand the thread's context to a new agent. */
  carryContext?(): boolean;
  /** `shipwreck.switchWhileRunning`: "ask" confirms before leaving a running turn. */
  switchWhileRunning?(): "keepRunning" | "ask";
  newId?: () => string;
}

export interface ConnState {
  status: ConnectionSlice["status"];
  detail?: string;
  client?: AgentClient;
}

export const isAuthRequired = (err: unknown): boolean =>
  (typeof err === "object" && err !== null && (err as { code?: unknown }).code === -32000) ||
  (err instanceof Error && /auth/i.test(err.message) && /required/i.test(err.message));

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Wait for `p`, but stop waiting once `signal` aborts: a superseded context
 * command must not hold the director while its agent call is still out.
 * The call itself goes on; its result is applied only if still current.
 */
export function untilAborted(p: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    p.then(done, done);
  });
}
