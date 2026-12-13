/**
 * SessionRegistry: every open thread and the agent session bound to it.
 *
 * - Keyed by threadId; any number of sessions run at once and none is
 *   "foreground". A session is bound to its thread when it is created, so a
 *   late answer can never land in another thread.
 * - Routes each DomainEvent by sessionId. Child (subagent) sessions route to
 *   their parent's thread. Events for a session that is not registered yet
 *   (they can precede the `session/new` answer) are held and replayed once
 *   it is.
 * - Implements ClientHandlers: permission requests and elicitations become
 *   cards in the asking session's thread.
 * - Emits transcript ops as `{threadId, rev, ops}` plus slice values
 *   (`session`, `queue`, `background`, `activity`) and terminal output.
 *
 * Pure TypeScript: no "vscode" import (lint-enforced).
 */

import type { Attachment, ThreadActivity } from "../types";
import type {
  AgentClient,
  AgentExit,
  BackgroundItem,
  ChangeTrackerPort,
  ClientHandlers,
  Clock,
  ConfigOption,
  Disposable,
  DomainEvent,
  ElicitationAnswer,
  Entry,
  EntryKey,
  McpServerSpec,
  ProfileCachePort,
  QueueItem,
  SessionSetup,
  SessionSlice,
  SlashCommand,
  TerminalFields,
  ThreadStorePort,
  TxOp,
  Usage,
} from "../protocol";
import { InteractionBroker, type InteractionOptions } from "./interactions";
import { ModelCatalog } from "./models";
import { PermissionPolicy, type PolicySettings } from "./policy";
import { buildPrompt } from "./prompt";
import { PromptQueue } from "./queue";
import { Transcript, entryKey, type DiffSighting } from "./transcript";
import { TurnRunner, type Prelude, type SendInput, type SendResult, type TurnTarget } from "./turns";

/** Entries loaded when a thread opens. */
export const DEFAULT_TAIL = 200;
/** Held events per unregistered session, and sessions held at once. */
const HOLD_EVENTS = 2_000;
const HOLD_SESSIONS = 64;
/** Terminal output kept per terminal, in characters. */
const TERMINAL_KEEP = 1 << 20;

export interface EngineDeps {
  clock: Clock;
  store: ThreadStorePort;
  changes?: ChangeTrackerPort;
  profiles?: ProfileCachePort;
  /** Read live on every permission request. */
  settings: () => PolicySettings;
  /** File text for attachments that carry none (embedded context). */
  readText?: (att: Attachment) => Promise<string | null>;
  /** Notification mirror for permission cards. */
  mirror?: InteractionOptions["mirror"];
  newId?: () => string;
  tailSize?: number;
}

export type EngineEvent =
  | { type: "tx"; threadId: string; rev: number; ops: TxOp[] }
  | { type: "session"; threadId: string; value: SessionSlice | null }
  | { type: "queue"; threadId: string; value: QueueItem[] }
  | { type: "background"; threadId: string; value: BackgroundItem[] | null }
  | { type: "activity"; value: ThreadActivity[] }
  /** `append.offset` is the character offset of `text` in the full output; text at or after it is replaced. */
  | {
      type: "terminal";
      threadId: string;
      terminalId: string;
      append?: { offset: number; text: string };
      state?: Partial<TerminalFields>;
    };

export interface AttachOptions {
  agentId: string;
  /** Keys the profile cache with agentId. */
  version?: string;
  cwd: string;
  additionalDirectories?: string[];
  mcpServers: McpServerSpec[];
}

interface Binding {
  client: AgentClient;
  sessionId: string;
  agentId: string;
  version?: string;
  cwd: string;
  additionalDirectories: string[];
  restored: boolean;
  createdAt: number;
}

interface TerminalBuf {
  fields: Partial<TerminalFields>;
  /** Output from `base` on; older text was dropped. */
  text: string;
  base: number;
}

const randomId = (): string => globalThis.crypto.randomUUID();

/** One open thread: its transcript, queue, turn state and bound session. */
export class ThreadSession {
  readonly transcript: Transcript;
  readonly queue: PromptQueue;
  readonly turns: TurnRunner;
  rev = 0;
  binding: Binding | undefined;
  /** Agent of the last bound session, kept for activity after detach. */
  lastAgentId: string | undefined;
  title: string | null = null;
  configOptions: ConfigOption[] = [];
  commands: SlashCommand[] = [];
  usage: Partial<Usage> | undefined;
  background: BackgroundItem[] | null = null;
  readonly children = new Set<string>();
  readonly terminals = new Map<string, TerminalBuf>();
  /** Set by a state event that arrives while a resume is pending; the resume answer must not override it. */
  stateSeen = false;
  /** Paths already reported to ChangeTrackerPort.touch, per tool entry or terminal. */
  private readonly touched = new Map<string, Set<string>>();
  /** Last reported kind of each tool call, so a later patch with only locations knows whether it reads. */
  private readonly toolKinds = new Map<string, string>();

  constructor(
    readonly threadId: string,
    entries: readonly Entry[],
    queued: readonly QueueItem[],
    private readonly r: SessionRegistry,
    private readonly d: Required<Pick<EngineDeps, "clock" | "store" | "newId">> & EngineDeps,
  ) {
    this.transcript = new Transcript({ now: () => d.clock.now(), entries, onDiff: (s) => this.ingest(s) });
    this.queue = new PromptQueue(
      queued,
      (items) => {
        d.store.saveQueue(threadId, items);
        r.emit({ type: "queue", threadId, value: items });
      },
      d.newId,
      () => d.clock.now(),
    );
    this.turns = new TurnRunner({
      clock: d.clock,
      newId: d.newId,
      transcript: this.transcript,
      queue: this.queue,
      changes: d.changes,
      target: () => this.target(),
      build: (text, attachments, t) => buildPrompt(text, attachments, t.client.caps, d.readText),
      publish: (ops) => this.publish(ops),
      changed: () => {
        this.emitSession();
        r.activityChanged();
      },
      dismissCards: (ids) => r.broker.cancelSessions(ids),
    });
  }

  /* ---------- slices ---------- */

  slice(): SessionSlice | null {
    const b = this.binding;
    if (!b) return null;
    return {
      threadId: this.threadId,
      sessionId: b.sessionId,
      agentId: b.agentId,
      title: this.title,
      cwd: b.cwd,
      state: this.turns.state,
      stopReason: this.turns.stopReason,
      ...(this.turns.unresponsive ? { unresponsive: true } : {}),
      configOptions: this.configOptions,
      commands: this.commands,
      ...(this.usage ? { usage: this.usage } : {}),
      restored: b.restored,
      createdAt: b.createdAt,
    };
  }

  activity(): ThreadActivity["state"] | undefined {
    if (this.r.broker.pendingIn(this.threadId) > 0 || this.turns.state === "requires_action") return "needs_input";
    if (this.turns.busy) return "running";
    return this.turns.outcome;
  }

  /* ---------- events ---------- */

  apply(e: DomainEvent, child?: string): void {
    this.publish(this.transcript.apply(e, child));
    if (e.t === "tool.upsert" && e.patch.kind) this.toolKinds.set(entryKey("tool_call", e.toolCallId, child), e.patch.kind);
    if (e.t === "tool.upsert" && e.patch.locations) {
      const key = entryKey("tool_call", e.toolCallId, child);
      const kind = this.toolKinds.get(key);
      this.touch(key, e.sessionId, e.patch.locations.map((l) => l.path), kind === "read" || kind === "search");
    } else if (e.t === "terminal.update" && e.patch.cwd) {
      this.touch(`terminal\n${e.terminalId}`, e.sessionId, [e.patch.cwd]);
    }
    if (child) {
      if (e.t === "terminal.update" || e.t === "terminal.chunk") this.terminal(e);
      return; // a child's config, usage and state are its own, not the parent's
    }
    switch (e.t) {
      case "state":
        this.stateSeen = true;
        if (e.background !== undefined) {
          this.background = e.background;
          this.r.emit({ type: "background", threadId: this.threadId, value: e.background });
        }
        this.turns.onState(e);
        return;
      case "config":
        this.configOptions = e.options;
        this.noteModels(false);
        this.emitSession();
        return;
      case "commands":
        this.commands = e.commands;
        this.emitSession();
        return;
      case "usage":
        this.usage = patchObject(this.usage ?? {}, e.patch);
        this.emitSession();
        return;
      case "info":
        if (e.title !== undefined) {
          this.title = e.title;
          this.emitSession();
        }
        return;
      case "terminal.update":
      case "terminal.chunk":
        this.terminal(e);
        return;
      default:
        return;
    }
  }

  private terminal(e: Extract<DomainEvent, { t: "terminal.update" | "terminal.chunk" }>): void {
    let buf = this.terminals.get(e.terminalId);
    if (!buf) this.terminals.set(e.terminalId, (buf = { fields: {}, text: "", base: 0 }));
    const out = (offset: number, text: string) =>
      this.r.emit({ type: "terminal", threadId: this.threadId, terminalId: e.terminalId, append: { offset, text } });
    if (e.t === "terminal.chunk") {
      const offset = buf.base + buf.text.length;
      buf.text += e.text;
      if (buf.text.length > TERMINAL_KEEP) {
        const drop = buf.text.length - TERMINAL_KEEP;
        buf.text = buf.text.slice(drop);
        buf.base += drop;
      }
      out(offset, e.text);
      return;
    }
    buf.fields = patchObject(buf.fields, e.patch);
    this.r.emit({ type: "terminal", threadId: this.threadId, terminalId: e.terminalId, state: buf.fields });
    if (e.output !== undefined) {
      buf.text = e.output.slice(-TERMINAL_KEEP);
      buf.base = 0;
      out(0, e.output);
    }
  }

  /** Terminal output kept for a view that joins late. */
  terminalOutput(terminalId: string): { offset: number; text: string; fields: Partial<TerminalFields> } | undefined {
    const b = this.terminals.get(terminalId);
    return b && { offset: b.base, text: b.text, fields: b.fields };
  }

  /* ---------- binding ---------- */

  bind(b: Binding, setup: SessionSetup, o: { fresh: boolean }): void {
    this.binding = b;
    this.lastAgentId = b.agentId;
    this.configOptions = setup.configOptions;
    this.commands = setup.commands;
    // After a resume the state snapshot may precede the answer; the answer must not reset it.
    if (!this.stateSeen) this.turns.reset(setup.state);
    this.stateSeen = false;
    this.noteModels(o.fresh);
    this.emitSession();
    this.r.activityChanged();
    this.turns.drain();
  }

  unbind(): Binding | undefined {
    const b = this.binding;
    this.binding = undefined;
    this.children.clear();
    this.touched.clear();
    this.toolKinds.clear();
    this.stateSeen = false;
    this.turns.reset("idle");
    this.emitSession();
    return b;
  }

  target(): TurnTarget | undefined {
    const b = this.binding;
    if (!b) return undefined;
    return {
      client: b.client,
      sessionId: b.sessionId,
      protocol: b.client.protocol,
      roots: [b.cwd, ...b.additionalDirectories],
      children: () => [...this.children],
    };
  }

  /* ---------- output ---------- */

  publish(ops: TxOp[]): void {
    if (!ops.length) return;
    this.rev++;
    this.d.store.append(this.threadId, ops);
    this.r.emit({ type: "tx", threadId: this.threadId, rev: this.rev, ops });
  }

  emitSession(): void {
    this.r.emit({ type: "session", threadId: this.threadId, value: this.slice() });
  }

  private noteModels(fresh: boolean): void {
    const b = this.binding;
    if (!b) return;
    void this.r.models
      .note({ agentId: b.agentId, version: b.version }, this.configOptions, { protocol: b.client.protocol, caps: b.client.caps, authMethods: b.client.authMethods }, { fresh })
      .catch(() => undefined);
  }

  /** A structured diff landed in a tool entry: store its body, then fill in the blob ref and exact stats. */
  private ingest(s: DiffSighting): void {
    const changes = this.d.changes;
    if (!changes) return;
    this.touch(s.key, s.sessionId, s.diff.changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])));
    void changes
      .ingestDiff(s.sessionId, s.diff)
      .then(({ patchRef, stats }) => {
        const e = this.transcript.get(s.key);
        if (e?.kind !== "tool_call" || e.content[s.index] !== s.view || s.view.type !== "diff") return;
        const content = e.content.slice();
        content[s.index] = { ...s.view, stats, ...(patchRef ? { patchRef } : {}) };
        this.publish(this.transcript.patch(s.key, { content }));
      })
      .catch(() => undefined);
  }

  /**
   * Reports paths a session touched, for change attribution. A subagent's
   * paths count for the bound session, whose turn fence covers its work.
   */
  private touch(source: string, sessionId: string, paths: readonly string[], readOnly = false): void {
    const changes = this.d.changes;
    if (!changes) return;
    // A read noted first must not hide a later edit of the same path by the same tool call.
    const seenKey = readOnly ? `${source}\nread` : source;
    let seen = this.touched.get(seenKey);
    if (!seen) this.touched.set(seenKey, (seen = new Set()));
    const fresh: string[] = [];
    for (const p of paths) {
      if (!p || seen.has(p)) continue;
      seen.add(p);
      fresh.push(p);
    }
    if (fresh.length) changes.touch(this.binding?.sessionId ?? sessionId, fresh, readOnly);
  }
}

function patchObject<T extends object>(base: Partial<T>, patch: { [K in keyof T]?: T[K] | null }): Partial<T> {
  const next: Partial<T> = { ...base };
  for (const k of Object.keys(patch) as (keyof T)[]) {
    const v = patch[k];
    if (v === undefined) continue;
    if (v === null) delete next[k];
    else next[k] = v as T[keyof T];
  }
  return next;
}

export class SessionRegistry {
  readonly broker: InteractionBroker;
  readonly policy = new PermissionPolicy();
  readonly models: ModelCatalog;
  /** Pass to AgentLauncher.launch. */
  readonly handlers: ClientHandlers;

  private readonly d: Required<Pick<EngineDeps, "clock" | "store" | "newId">> & EngineDeps;
  private readonly threads = new Map<string, ThreadSession>();
  /** sessionId -> thread, plus the child id when the session is a subagent. */
  private readonly bySession = new Map<string, { thread: ThreadSession; child?: string }>();
  private readonly parents = new Map<string, string>();
  private readonly held = new Map<string, DomainEvent[]>();
  private readonly watched = new Map<AgentClient, Disposable[]>();
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private lastActivity = "";

  constructor(deps: EngineDeps) {
    this.d = { newId: randomId, ...deps };
    this.models = new ModelCatalog(deps.profiles, () => deps.clock.now());
    this.broker = new InteractionBroker({
      policy: this.policy,
      settings: deps.settings,
      now: () => deps.clock.now(),
      newId: this.d.newId,
      mirror: deps.mirror,
      sink: {
        route: (sessionId) => {
          const hit = this.bySession.get(sessionId);
          if (!hit) return undefined;
          const chain = [sessionId];
          for (let p = this.parents.get(sessionId); p && !chain.includes(p); p = this.parents.get(p)) chain.push(p);
          return { threadId: hit.thread.threadId, sessionIds: chain, child: hit.child };
        },
        upsert: (threadId, entry) => {
          const t = this.threads.get(threadId);
          t?.publish(t.transcript.upsert(entry));
        },
        patch: (threadId, key, fields) => {
          const t = this.threads.get(threadId);
          t?.publish(t.transcript.patch(key, fields));
        },
      },
    });
    this.broker.onDidChange(() => this.activityChanged());
    this.handlers = {
      requestPermission: (req, signal) => this.broker.requestPermission(req, signal),
      elicit: (req, signal) => this.broker.elicit(req, signal),
      beforeWrite: (sessionId, path) => this.d.changes?.beforeWrite(sessionId, path) ?? Promise.resolve(),
    };
  }

  onEvent(cb: (e: EngineEvent) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }

  /** @internal */
  emit(e: EngineEvent): void {
    for (const cb of this.listeners) cb(e);
  }

  /* ---------- threads ---------- */

  /** Open a thread: its stored tail and queue come back with their keys, so later events update them in place. */
  async open(threadId: string): Promise<ThreadSession> {
    const have = this.threads.get(threadId);
    if (have) return have;
    const [page, queued] = await Promise.all([
      this.d.store.loadTail(threadId, this.d.tailSize ?? DEFAULT_TAIL),
      this.d.store.loadQueue(threadId),
    ]);
    // Another open of the same thread may have finished first.
    const again = this.threads.get(threadId);
    if (again) return again;
    const t = new ThreadSession(threadId, page.entries, queued, this, this.d);
    this.threads.set(threadId, t);
    return t;
  }

  get(threadId: string): ThreadSession | undefined {
    return this.threads.get(threadId);
  }

  list(): ThreadSession[] {
    return [...this.threads.values()];
  }

  /** Detach and forget a thread (deleted or closed). */
  async forget(threadId: string, o: { closeSession?: boolean } = {}): Promise<void> {
    await this.detach(threadId, { close: o.closeSession });
    this.threads.get(threadId)?.turns.dispose();
    this.threads.delete(threadId);
    this.activityChanged();
  }

  /* ---------- sessions ---------- */

  /** Create a session for a thread. The thread is fixed before the request goes out. */
  async start(threadId: string, client: AgentClient, o: AttachOptions): Promise<SessionSetup> {
    const thread = this.need(threadId);
    await this.detach(threadId, { close: true });
    this.watch(client);
    const dirs = client.caps.additionalDirectories ? (o.additionalDirectories ?? []) : [];
    const setup = await client.newSession({ cwd: o.cwd, ...(dirs.length ? { additionalDirectories: dirs } : {}), mcpServers: o.mcpServers });
    this.bySession.set(setup.sessionId, { thread });
    thread.bind(this.binding(client, setup.sessionId, o, dirs, false), setup, { fresh: true });
    this.release(setup.sessionId);
    return setup;
  }

  /** Reattach a thread to an existing session; with `replay`, history merges into the transcript without duplicates. */
  async resume(threadId: string, client: AgentClient, o: AttachOptions & { sessionId: string; replay: boolean }): Promise<SessionSetup> {
    const thread = this.need(threadId);
    await this.detach(threadId, { close: thread.binding?.sessionId !== o.sessionId });
    this.watch(client);
    // Registered first: the replay and the state snapshot arrive before the answer.
    this.bySession.set(o.sessionId, { thread });
    thread.stateSeen = false;
    if (o.replay) thread.transcript.beginReplay();
    const dirs = client.caps.additionalDirectories ? (o.additionalDirectories ?? []) : [];
    this.release(o.sessionId);
    try {
      const setup = await client.resume({
        sessionId: o.sessionId,
        cwd: o.cwd,
        ...(dirs.length ? { additionalDirectories: dirs } : {}),
        mcpServers: o.mcpServers,
        replay: o.replay,
      });
      thread.bind(this.binding(client, setup.sessionId, o, dirs, true), setup, { fresh: false });
      if (setup.replayTruncated) {
        thread.publish(
          thread.transcript.upsert({ key: entryKey("notice", this.d.newId()), kind: "notice", level: "warning", text: "The agent's history replay ended early; older messages may be missing.", ts: this.d.clock.now() }),
        );
      }
      return setup;
    } catch (err) {
      this.bySession.delete(o.sessionId);
      throw err;
    } finally {
      thread.transcript.endReplay();
    }
  }

  /** Unbind a thread's session; `close` also ends it at the agent (stopping its background work). */
  async detach(threadId: string, o: { close?: boolean } = {}): Promise<void> {
    const thread = this.threads.get(threadId);
    const b = thread?.binding;
    if (!thread || !b) return;
    const ids = [b.sessionId, ...thread.children];
    for (const id of ids) {
      this.bySession.delete(id);
      this.parents.delete(id);
    }
    this.broker.cancelSessions(ids);
    this.policy.setAllowAll(b.sessionId, false);
    thread.unbind();
    this.activityChanged();
    if (o.close) await b.client.close(b.sessionId).catch(() => undefined);
  }

  private binding(client: AgentClient, sessionId: string, o: AttachOptions, dirs: string[], restored: boolean): Binding {
    return { client, sessionId, agentId: o.agentId, version: o.version, cwd: o.cwd, additionalDirectories: dirs, restored, createdAt: this.d.clock.now() };
  }

  private need(threadId: string): ThreadSession {
    const t = this.threads.get(threadId);
    if (!t) throw new Error(`Thread ${threadId} is not open.`);
    return t;
  }

  /* ---------- routing ---------- */

  private watch(client: AgentClient): void {
    if (this.watched.has(client)) return;
    this.watched.set(client, [client.onEvent((e) => this.route(e)), client.onExit((x) => this.exited(client, x))]);
  }

  private route(e: DomainEvent): void {
    if (e.t === "elicitation.complete") {
      this.broker.completeElicitation(e.elicitationId);
      return;
    }
    if (e.t === "subagent") {
      const parent = this.bySession.get(e.parentSessionId);
      if (!parent) return this.hold(e.parentSessionId, e);
      if (!this.bySession.has(e.childSessionId)) {
        this.bySession.set(e.childSessionId, { thread: parent.thread, child: e.childSessionId });
        this.parents.set(e.childSessionId, e.parentSessionId);
        parent.thread.children.add(e.childSessionId);
      }
      parent.thread.apply(e, parent.child);
      this.release(e.childSessionId);
      return;
    }
    const hit = this.bySession.get(e.sessionId);
    if (!hit) return this.hold(e.sessionId, e);
    hit.thread.apply(e, hit.child);
  }

  private hold(sessionId: string, e: DomainEvent): void {
    let q = this.held.get(sessionId);
    if (!q) {
      if (this.held.size >= HOLD_SESSIONS) this.held.delete(this.held.keys().next().value!);
      this.held.set(sessionId, (q = []));
    }
    if (q.length < HOLD_EVENTS) q.push(e);
  }

  private release(sessionId: string): void {
    const q = this.held.get(sessionId);
    if (!q) return;
    this.held.delete(sessionId);
    for (const e of q) this.route(e);
  }

  private exited(client: AgentClient, x: AgentExit): void {
    for (const d of this.watched.get(client) ?? []) d.dispose();
    this.watched.delete(client);
    for (const thread of this.threads.values()) {
      if (thread.binding?.client !== client) continue;
      const busy = thread.turns.busy;
      void this.detach(thread.threadId);
      if (x.requested) continue;
      const detail = x.stderrTail?.trim().split("\n").pop();
      thread.publish(
        thread.transcript.upsert({
          key: entryKey("notice", this.d.newId()),
          kind: "notice",
          level: "error",
          text: `The agent stopped${x.code !== null ? ` (exit code ${x.code})` : x.signal ? ` (${x.signal})` : ""}.`,
          ...(detail ? { description: detail } : {}),
          action: { label: "Restart", command: "shipwreck.restartThread", arg: thread.threadId },
          ts: this.d.clock.now(),
        }),
      );
      if (busy) thread.turns.outcome = "failed";
    }
    this.activityChanged();
  }

  /* ---------- user actions ---------- */

  send(threadId: string, input: SendInput, prelude?: Prelude): Promise<SendResult> {
    const t = this.threads.get(threadId);
    return t ? t.turns.send(input, prelude) : Promise.resolve({ status: "rejected", reason: "This thread is not open." });
  }

  cancel(threadId: string): void {
    this.threads.get(threadId)?.turns.cancel();
  }

  retry(threadId: string, key: EntryKey): boolean {
    return this.threads.get(threadId)?.turns.retry(key) ?? false;
  }

  queueEdit(threadId: string, itemId: string, text: string, attachments?: Attachment[]): boolean {
    return this.threads.get(threadId)?.queue.edit(itemId, text, attachments) ?? false;
  }

  queueRemove(threadId: string, itemId: string): boolean {
    return !!this.threads.get(threadId)?.queue.remove(itemId);
  }

  queueMove(threadId: string, itemId: string, index: number): boolean {
    return this.threads.get(threadId)?.queue.move(itemId, index) ?? false;
  }

  queueSendNow(threadId: string, itemId: string): boolean {
    return this.threads.get(threadId)?.turns.sendNow(itemId) ?? false;
  }

  answerPermission(threadId: string, key: EntryKey, optionId?: string): boolean {
    return this.broker.answerPermission(threadId, key, optionId);
  }

  answerElicitation(threadId: string, key: EntryKey, answer: ElicitationAnswer): boolean {
    return this.broker.answerElicitation(threadId, key, answer);
  }

  /** `shipwreck.permission.approve` / `.reject`: the newest pending card of the thread. */
  respondNewest(threadId: string, verdict: "approve" | "reject"): boolean {
    return this.broker.respondNewest(threadId, verdict);
  }

  /** Allow every permission request of the thread's session and its subagents without asking. */
  setAllowAll(threadId: string, on: boolean): void {
    const b = this.threads.get(threadId)?.binding;
    if (b) this.policy.setAllowAll(b.sessionId, on);
  }

  async setConfigOption(threadId: string, configId: string, value: string | boolean): Promise<void> {
    const t = this.need(threadId);
    const b = t.binding;
    if (!b) throw new Error("No agent session is attached to this thread.");
    const options = await b.client.setConfigOption(b.sessionId, configId, value);
    if (t.binding === b) t.apply({ t: "config", sessionId: b.sessionId, options });
  }

  /** Stop one tool call; only while its entry advertises cancel. */
  async cancelTool(threadId: string, toolCallId: string): Promise<boolean> {
    const t = this.threads.get(threadId);
    const b = t?.binding;
    const e = t?.transcript.get(entryKey("tool_call", toolCallId));
    if (!b || !b.client.cancelTool || e?.kind !== "tool_call" || !e.canCancel) return false;
    await b.client.cancelTool(b.sessionId, toolCallId);
    return true;
  }

  async cancelTerminal(threadId: string, terminalId: string): Promise<boolean> {
    const t = this.threads.get(threadId);
    const b = t?.binding;
    if (!b || !b.client.cancelTerminal || !t.terminals.get(terminalId)?.fields.canCancel) return false;
    await b.client.cancelTerminal(b.sessionId, terminalId);
    return true;
  }

  /** The user looked at the thread: "done" and "failed" clear. */
  markSeen(threadId: string): void {
    const t = this.threads.get(threadId);
    if (!t || !t.turns.outcome) return;
    t.turns.outcome = undefined;
    this.activityChanged();
  }

  /** Model lists from the live sessions' own options; for the picker when it opens. */
  refreshModels(): void {
    for (const t of this.threads.values()) if (t.binding) t.apply({ t: "config", sessionId: t.binding.sessionId, options: t.configOptions });
  }

  /* ---------- activity ---------- */

  activity(): ThreadActivity[] {
    const out: ThreadActivity[] = [];
    for (const t of this.threads.values()) {
      const state = t.activity();
      const agentId = t.binding?.agentId ?? t.lastAgentId;
      if (state && agentId) out.push({ threadId: t.threadId, agentId, state, updatedAt: 0 });
    }
    return out;
  }

  /** @internal */
  activityChanged(): void {
    const now = this.activity();
    const sig = JSON.stringify(now);
    if (sig === this.lastActivity) return;
    this.lastActivity = sig;
    const ts = this.d.clock.now();
    this.emit({ type: "activity", value: now.map((a) => ({ ...a, updatedAt: ts })) });
  }

  dispose(): void {
    for (const ds of this.watched.values()) for (const d of ds) d.dispose();
    this.watched.clear();
    for (const t of this.threads.values()) t.turns.dispose();
    this.listeners.clear();
  }
}
