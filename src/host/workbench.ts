/**
 * Workbench: threads, the agent sessions bound to them, and the agent the
 * user picked, on top of the session engine and the agent pool.
 *
 * - Any number of threads run at once. A view shows one thread; the sidebar
 *   follows the focused thread, a panel stays on its own.
 * - A new chat is a draft thread: it has an id (so the engine can hold its
 *   session) but no stored meta until the first prompt.
 * - Context commands (pick an agent, new chat, open a thread) run through a
 *   Director per view: the newest one wins and a superseded one applies
 *   nothing.
 * - Agents start on intent (picking an agent or a thread, sending), never
 *   at activation.
 *
 * No "vscode" import: VS Code specifics arrive through `HostUi`.
 */

import type { Attachment, ThreadMeta } from "../types";
import type {
  AgentClient,
  Clock,
  ConnectionSlice,
  Disposable,
  Entry,
  McpServerSpec,
  TxOp,
} from "../protocol";
import type { SessionRegistry } from "../engine/sessions";
import { modelOption } from "../engine/models";
import { buildHandoffInput, buildTranscript, handoffPrelude } from "../engine/handoffInput";
import type { Prelude, SendResult } from "../engine/turns";
import { Director, isAborted } from "./director";
import type { HostStateStore, ThreadState } from "./hostState";
import type { ViewContext } from "./viewHub";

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

interface ConnState {
  status: ConnectionSlice["status"];
  detail?: string;
  client?: AgentClient;
}

const isAuthRequired = (err: unknown): boolean =>
  (typeof err === "object" && err !== null && (err as { code?: unknown }).code === -32000) ||
  (err instanceof Error && /auth/i.test(err.message) && /required/i.test(err.message));

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Wait for `p`, but stop waiting once `signal` aborts: a superseded context
 * command must not hold the director while its agent call is still out.
 * The call itself goes on; its result is applied only if still current.
 */
function untilAborted(p: Promise<unknown>, signal: AbortSignal): Promise<void> {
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

export class Workbench implements Disposable {
  private activeAgentId: string | null;
  private pendingAgentId: string | undefined;
  private readonly conns = new Map<string, ConnState>();
  private readonly attaching = new Map<string, { agentId: string; p: Promise<boolean> }>();
  /** Threads with no stored meta yet. */
  private readonly drafts = new Set<string>();
  /** Drafts a newer pick replaced; their late sessions are closed. */
  private readonly abandoned = new Set<string>();
  private readonly directors = new Map<string, Director>();
  private readonly retains = new Map<string, Disposable>();
  private readonly subs: Disposable[] = [];
  private readonly newId: () => string;

  constructor(private readonly d: WorkbenchDeps) {
    this.newId = d.newId ?? (() => globalThis.crypto.randomUUID());
    this.activeAgentId = d.memory.get<string>("shipwreck.lastAgent") ?? null;
    this.subs.push(
      d.registry.onEvent((e) => {
        if (e.type === "activity") this.onActivity(e.value);
        else if (e.type === "session" && e.value?.title && !this.drafts.has(e.threadId)) this.agentTitle(e.threadId, e.value.title);
      }),
    );
    this.publishAgents();
    this.publishThreads();
  }

  /* ================= reading ================= */

  get agentId(): string | null {
    return this.activeAgentId;
  }

  isDraft(threadId: string): boolean {
    return this.drafts.has(threadId);
  }

  threadState(threadId: string): ThreadState {
    const t = this.d.registry.get(threadId);
    const client = t?.binding?.client;
    return {
      session: t?.slice() ?? null,
      caps: client ? { ...client.caps, protocol: client.protocol } : null,
      queue: t ? [...t.queue.items] : [],
      background: t?.background ?? null,
    };
  }

  tail(threadId: string): { entries: Entry[]; hasMore: boolean } {
    const all = this.d.registry.get(threadId)?.transcript.entries ?? [];
    const entries = all.slice(-VIEW_TAIL);
    return { entries, hasMore: all.length > entries.length };
  }

  /** The ACP session bound to a thread, for change attribution of IDE tool edits. */
  sessionOf(threadId: string): string | undefined {
    return this.d.registry.get(threadId)?.binding?.sessionId;
  }

  agentOf(threadId: string): string | undefined {
    const t = this.d.registry.get(threadId);
    return t?.binding?.agentId ?? t?.lastAgentId;
  }

  /* ================= context commands ================= */

  /**
   * Leaving a thread whose turn is running: keep it going, or (with
   * `switchWhileRunning: "ask"`) let the user stop it or stay. False: stay.
   */
  private async leave(view: ViewContext | undefined): Promise<boolean> {
    const current = view ? view.threadId : this.d.focused();
    if (!current || !this.d.registry.get(current)?.turns.busy || this.d.switchWhileRunning?.() !== "ask") return true;
    const pick = await this.d.ui.confirm("The agent is still working in this chat.", "Keep it running", "Stop it");
    if (!pick) return false;
    if (pick === "Stop it") this.d.registry.cancel(current);
    return true;
  }

  /** A new empty chat in the view, on the picked agent. */
  newChat(view?: ViewContext): Promise<void> {
    return this.direct(view, "new chat", async (signal) => {
      if (!(await this.leave(view))) return;
      const id = this.draft(view);
      if (this.activeAgentId) await untilAborted(this.attach(id, this.activeAgentId, signal), signal);
    });
  }

  /** Make a fresh draft and show it in the view (the sidebar when none). */
  draft(view?: ViewContext): string {
    const prev = view?.threadId ?? (view ? undefined : this.d.focused());
    if (prev && this.drafts.has(prev)) this.abandon(prev);
    const id = this.newId();
    this.drafts.add(id);
    this.pendingAgentId = undefined;
    this.d.show(view?.viewId, id, { draft: true });
    this.publishThreads();
    this.publishAgents();
    return id;
  }

  /**
   * Pick an agent. A thread with history keeps it and hands its context to
   * the new agent on the next send; a busy thread keeps running and the
   * view moves to a new chat; a draft is replaced by a new draft.
   */
  selectAgent(agentId: string, view?: ViewContext): Promise<void> {
    if (!this.d.agents.available(agentId)) {
      this.publishAgents();
      return Promise.resolve();
    }
    return this.direct(view, `select ${agentId}`, async (signal) => {
      if (!(await this.leave(view))) return;
      const current = view ? view.threadId : this.d.focused();
      const t = current ? this.d.registry.get(current) : undefined;
      const meta = current ? this.d.store.getMeta(current) : undefined;
      this.setActive(agentId);
      if (current && t?.binding?.agentId === agentId && this.conn(agentId).status === "connected") {
        this.pendingAgentId = undefined;
        this.publishAgents();
        return;
      }
      if (current && meta && t && t.transcript.size > 0 && !t.turns.busy) {
        this.pendingAgentId = t.binding?.agentId === agentId ? undefined : agentId;
        this.publishAgents();
        await untilAborted(this.attach(current, agentId, signal, { fresh: true }), signal);
        return;
      }
      const id = this.draft(view);
      await untilAborted(this.attach(id, agentId, signal), signal);
    });
  }

  /** Show a stored thread and reattach its session (the agent starts if needed). */
  openThread(threadId: string, view?: ViewContext): Promise<void> {
    const meta = this.d.store.getMeta(threadId);
    if (!meta) return Promise.resolve();
    return this.direct(view, `open ${threadId}`, async (signal) => {
      if ((view ? view.threadId : this.d.focused()) !== threadId && !(await this.leave(view))) return;
      await this.d.registry.open(threadId);
      signal.throwIfAborted();
      const prev = view?.threadId ?? (view ? undefined : this.d.focused());
      if (prev && prev !== threadId && this.drafts.has(prev)) this.abandon(prev);
      this.pendingAgentId = undefined;
      this.d.show(view?.viewId, threadId, { draft: false });
      this.publishThreads();
      this.d.registry.markSeen(threadId);
      const bound = this.d.registry.get(threadId)?.binding?.agentId;
      const backings = [...meta.backing].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      const agentId = bound ?? backings.find((b) => b.agentId === this.activeAgentId)?.agentId ?? backings[0]?.agentId;
      if (!agentId || !this.d.agents.available(agentId)) {
        this.publishAgents();
        return;
      }
      this.setActive(agentId);
      await untilAborted(this.attach(threadId, agentId, signal), signal);
    });
  }

  /* ================= sessions ================= */

  /**
   * Bind `threadId` to a session of `agentId`: already bound > resume the
   * thread's last session of that agent > a new session. Concurrent calls
   * for the same thread and agent share one attempt.
   */
  attach(threadId: string, agentId: string, signal?: AbortSignal, o: { fresh?: boolean } = {}): Promise<boolean> {
    const have = this.attaching.get(threadId);
    if (have && have.agentId === agentId) return have.p;
    const p = this.attachInner(threadId, agentId, signal, o).finally(() => {
      if (this.attaching.get(threadId)?.p === p) this.attaching.delete(threadId);
    });
    this.attaching.set(threadId, { agentId, p });
    return p;
  }

  private async attachInner(threadId: string, agentId: string, signal: AbortSignal | undefined, o: { fresh?: boolean }): Promise<boolean> {
    const t = await this.d.registry.open(threadId);
    if (t.binding?.agentId === agentId && this.conn(agentId).client === t.binding.client) return true;
    const live = this.conn(agentId).client;
    if (!live) this.setConn(agentId, { status: "connecting" });
    let client: AgentClient;
    try {
      client = await this.d.agents.acquire(agentId);
    } catch (err) {
      if (this.superseded(signal, threadId)) return false;
      const text = message(err);
      this.setConn(agentId, { status: "error", detail: text });
      this.d.ui.toast("error", `Could not start agent: ${text}`);
      return false;
    }
    if (this.conn(agentId).client !== client) this.watchExit(agentId, client);
    if (this.superseded(signal, threadId)) return false;
    if (client.caps.authStatus && client.authStatus) {
      const st = await client.authStatus().catch(() => undefined);
      if (st?.state === "unauthenticated") {
        this.setConn(agentId, { status: "auth_required", detail: "Sign in to continue.", client });
        return false;
      }
    }
    if (t.binding?.agentId === agentId && t.binding.client === client) {
      this.setConn(agentId, { status: "connected", client });
      return true;
    }
    const roots = this.d.roots();
    const base = { agentId, version: this.d.agents.version(agentId), cwd: roots[0] ?? process.cwd(), additionalDirectories: roots.slice(1) };
    const mcpServers = await this.d.mcpServers(client, threadId);
    const meta = this.d.store.getMeta(threadId);
    // An imported thread starts empty: its history comes from the agent's replay.
    const replay = !!meta?.source && t.transcript.size === 0;
    const backing = o.fresh
      ? undefined
      : meta?.backing.filter((b) => b.agentId === agentId).sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
    try {
      let sessionId: string | undefined;
      if (backing && client.caps.resume) {
        try {
          sessionId = (await this.d.registry.resume(threadId, client, { ...base, mcpServers, sessionId: backing.sessionId, replay })).sessionId;
        } catch (err) {
          if (isAuthRequired(err)) throw err;
          if (!this.superseded(signal, threadId)) this.d.ui.toast("warning", "Couldn't resume the previous session; the agent starts fresh.");
        }
      }
      if (!sessionId && backing && replay && !client.caps.resume) throw new Error("This agent cannot reopen its sessions.");
      if (!sessionId) {
        sessionId = (await this.d.registry.start(threadId, client, { ...base, mcpServers })).sessionId;
        if (meta) this.noteBacking(threadId, agentId, sessionId, backing ? 0 : undefined);
      }
      this.d.bindChanges?.(sessionId, threadId);
      void this.applyPreferredModel(threadId, agentId);
      if (this.abandoned.has(threadId)) {
        void this.d.registry.forget(threadId, { closeSession: true });
        return false;
      }
      this.setConn(agentId, { status: "connected", client });
      return true;
    } catch (err) {
      if (this.abandoned.has(threadId)) {
        void this.d.registry.forget(threadId);
        return false;
      }
      if (isAuthRequired(err)) {
        this.setConn(agentId, { status: "auth_required", detail: "The agent requires authentication.", client });
      } else {
        this.setConn(agentId, { status: "connected", client });
        if (!this.superseded(signal, threadId)) this.d.ui.toast("error", `Could not create session: ${message(err)}`);
      }
      return false;
    }
  }

  /** Send from a view: attach first if needed; a thread switching agents carries a handoff. */
  async send(view: ViewContext | undefined, text: string, attachments: Attachment[] = []): Promise<SendResult> {
    let threadId = view ? view.threadId : this.d.focused();
    if (!threadId) threadId = this.draft(view);
    const inflight = this.attaching.get(threadId);
    if (inflight) await inflight.p;
    const t = await this.d.registry.open(threadId);
    let agentId = t.binding?.agentId ?? this.activeAgentId ?? undefined;
    if (this.pendingAgentId && this.d.focused() === threadId) agentId = this.pendingAgentId;
    if (!agentId) return { status: "rejected", reason: "Select an agent first." };
    if (this.conn(agentId).status === "auth_required") return { status: "rejected", reason: "Sign in to the agent first." };
    if (t.binding?.agentId !== agentId && !(await this.attach(threadId, agentId))) {
      return { status: "rejected", reason: this.conn(agentId).detail ?? "The agent is not connected." };
    }
    const b = t.binding;
    if (!b) return { status: "rejected", reason: "The agent is not connected." };
    const meta = this.ensureMeta(threadId, b.agentId, b.sessionId, text);
    const prelude = await this.handoff(threadId, meta, b.agentId, t.transcript.entries);
    const result = await this.d.registry.send(threadId, { text, attachments }, prelude);
    if (result.status === "sent") {
      if (this.pendingAgentId === b.agentId) {
        this.pendingAgentId = undefined;
        this.publishAgents();
      }
      this.noteBacking(threadId, b.agentId, b.sessionId, t.transcript.size);
      this.d.store.updateMeta(threadId, { updatedAt: this.d.clock.now(), preview: text.slice(0, 120) });
      this.publishThreads();
    }
    return result;
  }

  /** A prompt from an editor command (notes, fix): to `threadId`, or the focused thread. Rejections become a toast. */
  async sendText(threadId: string | undefined, text: string, attachments: Attachment[]): Promise<SendResult> {
    return this.report(await this.send(threadId ? { viewId: "", threadId } : undefined, text, attachments));
  }

  private report(r: SendResult): SendResult {
    if (r.status === "rejected") this.d.ui.toast("warning", r.reason);
    return r;
  }

  /** Start the picked agent's process ahead of the first send; no session yet. */
  warm(): void {
    const agentId = this.activeAgentId;
    if (!agentId || !this.d.agents.available(agentId) || this.conn(agentId).client) return;
    void this.d.agents.acquire(agentId).catch(() => undefined);
  }

  /** Sign in to the active agent, then attach the focused thread. */
  async authenticate(methodId?: string, view?: ViewContext): Promise<void> {
    const agentId = this.activeAgentId;
    if (!agentId) return;
    const client = this.conn(agentId).client ?? (await this.d.agents.acquire(agentId).catch(() => undefined));
    if (!client) return;
    const method = methodId ? client.authMethods.find((m) => m.methodId === methodId) : client.authMethods[0];
    if (!method) {
      this.d.ui.toast("info", methodId ? `Unknown sign-in method "${methodId}".` : "This agent does not advertise sign-in methods.");
      return;
    }
    try {
      if (method.type === "terminal") {
        if (!(await this.d.agents.terminalLogin(agentId, method.methodId))) throw new Error("Sign-in did not complete.");
      } else {
        await client.login(method.methodId);
      }
    } catch (err) {
      this.setConn(agentId, { status: "auth_required", detail: message(err), client });
      this.d.ui.toast("error", `Authentication failed: ${message(err)}`);
      return;
    }
    this.setConn(agentId, { status: "connecting", client });
    const threadId = (view ? view.threadId : this.d.focused()) ?? this.draft(view);
    const fresh = !!this.pendingAgentId && this.d.registry.get(threadId)?.binding?.agentId !== agentId;
    await this.attach(threadId, agentId, undefined, { fresh });
  }

  /** Sign out of the active agent (only when it advertises logout). */
  async signOut(): Promise<void> {
    const agentId = this.activeAgentId;
    const client = agentId ? this.conn(agentId).client : undefined;
    if (!agentId || !client?.logout) {
      this.d.ui.toast("info", "The agent does not offer signing out.");
      return;
    }
    await client.logout();
    this.setConn(agentId, { status: "auth_required", detail: "Signed out.", client });
  }

  /* ================= models and imports ================= */

  /** The model picked for an agent, applied to its new sessions. */
  preferredModel(agentId: string): string | undefined {
    return this.d.memory.get<Record<string, string>>("shipwreck.preferredModels")?.[agentId];
  }

  /** Pick an agent's model (or just the agent): switches the view's agent when needed, then sets the option. */
  async pickModel(agentId: string, value: string | undefined, view?: ViewContext): Promise<void> {
    if (value) {
      const all = this.d.memory.get<Record<string, string>>("shipwreck.preferredModels") ?? {};
      await this.d.memory.update("shipwreck.preferredModels", { ...all, [agentId]: value });
      this.onPreferredModel?.();
    }
    const threadId = view ? view.threadId : this.d.focused();
    const bound = threadId ? this.d.registry.get(threadId)?.binding : undefined;
    if (bound?.agentId !== agentId) {
      await this.selectAgent(agentId, view);
      return;
    }
    if (threadId && value) await this.applyPreferredModel(threadId, agentId);
  }

  /** Called when a preferred model changes (the models slice republishes). */
  onPreferredModel: (() => void) | undefined;

  private async applyPreferredModel(threadId: string, agentId: string): Promise<void> {
    const want = this.preferredModel(agentId);
    const t = this.d.registry.get(threadId);
    if (!want || !t?.binding || t.binding.agentId !== agentId) return;
    const opt = modelOption(t.configOptions);
    if (!opt || opt.currentValue === want) return;
    await this.d.registry.setConfigOption(threadId, opt.configId, want).catch(() => undefined);
  }

  /** A thread over an agent's own session; it opens by replaying the agent's history. */
  async importSession(agentId: string, sessionId: string, title: string | undefined, view?: ViewContext): Promise<void> {
    const id = `imp:${agentId}:${sessionId}`;
    if (!this.d.store.getMeta(id)) {
      const now = this.d.clock.now();
      this.d.store.putMeta({
        id,
        title: title?.trim() || "Untitled chat",
        workspace: this.d.roots()[0],
        createdAt: now,
        updatedAt: now,
        agents: [agentId],
        backing: [{ agentId, sessionId, coveredEntries: 0, lastUsedAt: now }],
        source: { kind: "acp-import", agentId, sessionId },
      });
      this.publishThreads();
    }
    await this.openThread(id, view);
  }

  /** The active agent's own sessions, for import. */
  async listNativeSessions(all?: boolean): Promise<void> {
    const agentId = this.activeAgentId;
    const client = agentId ? this.conn(agentId).client : undefined;
    if (!client?.caps.list) return;
    const sessions: { sessionId: string; title?: string | null; cwd: string; updatedAt?: string | null }[] = [];
    try {
      for await (const s of client.list(all ? {} : { cwd: this.d.roots()[0] })) {
        sessions.push({ sessionId: s.sessionId, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt });
        if (sessions.length >= 500) break;
      }
    } catch {
      return;
    }
    if (agentId === this.activeAgentId) this.d.state.update("threads", { nativeSessions: sessions });
  }

  /* ================= threads ================= */

  async deleteThread(threadId: string, view?: ViewContext): Promise<void> {
    const meta = this.d.store.getMeta(threadId);
    if (!meta) return;
    if (this.d.registry.get(threadId)?.turns.busy) {
      this.d.ui.toast("info", "Stop the agent working in this thread first.");
      return;
    }
    const client = this.d.registry.get(threadId)?.binding?.client;
    const remote = client?.caps.delete && client.delete ? this.sessionOf(threadId) : undefined;
    const choice = await this.d.ui.confirm(`Delete "${meta.title}"?`, "Delete", ...(remote ? ["Delete everywhere"] : []));
    if (!choice) return;
    if (choice === "Delete everywhere" && remote && client?.delete) await client.delete(remote).catch(() => undefined);
    const shown = view?.threadId === threadId || this.d.focused() === threadId;
    await this.d.registry.forget(threadId, { closeSession: true });
    this.d.store.unpin?.(threadId);
    await this.d.store.deleteThread(threadId);
    // The view moves to a new chat in the same update that drops the thread.
    if (shown) this.draft(view);
    else this.publishThreads();
  }

  renameThread(threadId: string, title: string): void {
    const t = title.trim();
    if (!t || !this.d.store.getMeta(threadId)) return;
    this.d.store.updateMeta(threadId, { title: t, titleIsUser: true });
    this.publishThreads();
    const b = this.d.registry.get(threadId)?.binding;
    if (b?.client.caps.title && b.client.setTitle) void b.client.setTitle(b.sessionId, t).catch(() => undefined);
  }

  updateThread(threadId: string, patch: Pick<Partial<ThreadMeta>, "pinned" | "archived">): void {
    if (!this.d.store.getMeta(threadId)) return;
    this.d.store.updateMeta(threadId, patch);
    this.publishThreads();
  }

  /** Thread metadata changed outside (scope setting). */
  publishThreads(): void {
    const focused = this.d.focused();
    this.d.state.update("threads", {
      list: this.d.store.listMeta(),
      activeThreadId: focused && !this.drafts.has(focused) ? focused : undefined,
    });
  }

  /* ================= agents ================= */

  setActive(agentId: string | null): void {
    if (this.activeAgentId === agentId) return;
    this.activeAgentId = agentId;
    if (agentId) void this.d.memory.update("shipwreck.lastAgent", agentId);
    this.publishAgents();
  }

  /** The agent list changed (install, uninstall, registry). */
  publishAgents(): void {
    this.d.state.update("agents", { activeAgentId: this.activeAgentId, pendingAgentId: this.pendingAgentId });
    this.publishConnection();
  }

  conn(agentId: string): ConnState {
    return this.conns.get(agentId) ?? { status: "disconnected" };
  }

  private setConn(agentId: string, c: ConnState): void {
    const prev = this.conns.get(agentId);
    this.conns.set(agentId, { ...c, client: c.client ?? prev?.client });
    if (agentId === this.activeAgentId) this.publishConnection();
  }

  private publishConnection(): void {
    const agentId = this.activeAgentId;
    const c = agentId ? this.conn(agentId) : undefined;
    const client = c?.client;
    this.d.state.set("connection", {
      agentId,
      status: c?.status ?? "disconnected",
      ...(c?.status === "connected" && client ? { detail: client.agentInfo.title ?? client.agentInfo.name } : c?.detail ? { detail: c.detail } : {}),
      ...(client ? { protocol: client.protocol } : {}),
      authMethods: c?.status === "auth_required" && client ? client.authMethods : [],
    });
  }

  private watchExit(agentId: string, client: AgentClient): void {
    const sub = client.onExit(() => {
      sub.dispose();
      if (this.conns.get(agentId)?.client !== client) return;
      this.conns.set(agentId, { status: "disconnected" });
      if (agentId === this.activeAgentId) this.publishConnection();
    });
    this.subs.push(sub);
  }

  /* ================= internals ================= */

  private direct(view: ViewContext | undefined, label: string, fn: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const key = view?.viewId ?? "sidebar";
    let dir = this.directors.get(key);
    if (!dir) this.directors.set(key, (dir = new Director()));
    return dir.run(label, fn).catch((err: unknown) => {
      if (!isAborted(err)) throw err;
    });
  }

  private superseded(signal: AbortSignal | undefined, threadId: string): boolean {
    return !!signal?.aborted || this.abandoned.has(threadId);
  }

  private abandon(threadId: string): void {
    this.drafts.delete(threadId);
    this.abandoned.add(threadId);
    if (!this.attaching.has(threadId)) void this.d.registry.forget(threadId, { closeSession: true });
  }

  private ensureMeta(threadId: string, agentId: string, sessionId: string, firstPrompt: string): ThreadMeta {
    const have = this.d.store.getMeta(threadId);
    if (have) {
      if (!have.agents.includes(agentId)) this.d.store.updateMeta(threadId, { agents: [...have.agents, agentId] });
      this.noteBacking(threadId, agentId, sessionId);
      return this.d.store.getMeta(threadId)!;
    }
    const now = this.d.clock.now();
    const meta: ThreadMeta = {
      id: threadId,
      title: firstPrompt.trim().replace(/\s+/g, " ").slice(0, 60) || "Untitled chat",
      workspace: this.d.roots()[0],
      createdAt: now,
      updatedAt: now,
      agents: [agentId],
      backing: [{ agentId, sessionId, coveredEntries: 0, lastUsedAt: now }],
    };
    this.drafts.delete(threadId);
    this.d.store.putMeta(meta);
    this.d.store.pin?.(threadId);
    this.publishThreads();
    return meta;
  }

  /** Record the session backing a thread for an agent; `covered` is how many entries it has seen. */
  private noteBacking(threadId: string, agentId: string, sessionId: string, covered?: number): void {
    const meta = this.d.store.getMeta(threadId);
    if (!meta) return;
    const now = this.d.clock.now();
    const keep = meta.backing.filter((b) => b.agentId !== agentId || b.sessionId === sessionId);
    const cur = keep.find((b) => b.sessionId === sessionId && b.agentId === agentId);
    const next = cur
      ? keep.map((b) => (b === cur ? { ...b, lastUsedAt: now, coveredEntries: covered ?? b.coveredEntries } : b))
      : [...keep, { agentId, sessionId, coveredEntries: covered ?? 0, lastUsedAt: now }];
    const agents = meta.agents.includes(agentId) ? meta.agents : [...meta.agents, agentId];
    this.d.store.updateMeta(threadId, { backing: next, agents });
  }

  /** What a send to `agentId` must carry so the agent sees the thread's history it missed. */
  private async handoff(threadId: string, meta: ThreadMeta, agentId: string, entries: readonly Entry[]): Promise<Prelude | undefined> {
    const backing = meta.backing.find((b) => b.agentId === agentId && b.sessionId === this.sessionOf(threadId));
    const since = Math.min(backing?.coveredEntries ?? 0, entries.length);
    const others = meta.agents.some((a) => a !== agentId) || entries.slice(since).some((e) => e.kind === "handoff");
    if (since >= entries.length || !others || this.d.carryContext?.() === false) return undefined;
    const name = (id: string) => this.d.agents.name(id);
    const h = buildHandoffInput(entries, { firstAgentId: meta.agents[0], agentName: name, since });
    if (!h) return undefined;
    const uri = await this.d.writeTranscript(threadId, buildTranscript(entries, { firstAgentId: meta.agents[0], agentName: name }));
    return handoffPrelude(h, { id: this.newId(), toAgentId: agentId, transcriptUri: uri, now: this.d.clock.now() });
  }

  private agentTitle(threadId: string, title: string): void {
    const meta = this.d.store.getMeta(threadId);
    if (!meta || meta.titleIsUser || meta.title === title) return;
    this.d.store.updateMeta(threadId, { title });
    this.publishThreads();
  }

  /** Busy threads keep their agent alive; finished turns are flushed to disk. */
  private onActivity(list: readonly { threadId: string; agentId: string; state: string }[]): void {
    const busy = new Map<string, string>();
    for (const a of list) if (a.state === "running" || a.state === "needs_input") busy.set(a.threadId, a.agentId);
    for (const [threadId, r] of this.retains) {
      if (busy.has(threadId)) continue;
      r.dispose();
      this.retains.delete(threadId);
    }
    let finished = false;
    for (const [threadId, agentId] of busy) {
      if (!this.retains.has(threadId)) this.retains.set(threadId, this.d.agents.retain(agentId, `turn:${threadId}`));
    }
    for (const a of list) if (a.state === "done" || a.state === "failed") finished = true;
    if (finished) void this.d.store.flush().catch(() => undefined);
    this.d.state.set("activity", list as never);
  }

  /** Tear down: no agent calls, just drop listeners and timers. */
  dispose(): void {
    for (const d of this.directors.values()) d.dispose();
    for (const r of this.retains.values()) r.dispose();
    for (const s of this.subs.splice(0)) s.dispose();
  }
}

/** Ops that change a thread's stored transcript, for callers that need only the shape. */
export type ThreadOps = { threadId: string; ops: readonly TxOp[] };
