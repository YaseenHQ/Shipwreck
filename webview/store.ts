/*
 * Webview store.
 *
 * - State changes apply at once; listeners are told once per animation frame,
 *   and only the listeners of what changed: one field, one transcript entry,
 *   the entry order, or one terminal. A streamed chunk re-renders one row.
 * - Each thread's transcript is a Map from entry key to entry plus an ordered
 *   key array, so an append touches one entry and the array only changes on
 *   insert or remove.
 * - Speaks the 0.2.0 view contract (src/protocol/view.ts): hello/init, slice
 *   patches, `tx.ops` with rev and resync, `result` by requestId. Until
 *   Phase C it also accepts the 0.1.x host messages, translated in one place
 *   (`legacyMessage`).
 */
import { useCallback, useRef, useSyncExternalStore } from "react";
import type {
  AgentDescriptor,
  AgentModels,
  Attachment,
  AuthMethodInfo,
  ChatEntry,
  ConnectionStatus,
  EditorContext,
  HostMessage as LegacyHostMessage,
  MentionResult,
  SessionMeta,
  SessionSummary,
  ThreadActivity,
  ThreadMeta,
  WorkspaceInfo,
} from "../src/types";
import type { BackgroundItem, BlobRef, Entry, EntryKey, ProtocolVersion, QueueItem, SessionState } from "../src/protocol/domain";
import type { HostMsg, HostState, SliceName, TxOp, ViewMsg } from "../src/protocol/view";
import { authMethodInfo, legacyEntry, LOCAL_BLOB_PREFIX, localBlob, sessionMeta, type BlobValue, type ViewEntry } from "./model";

/* ================= host bridge ================= */

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };

const api = acquireVsCodeApi();

export function post(msg: ViewMsg): void {
  api.postMessage(msg);
}

/* ================= state ================= */

export interface Notice {
  id: number;
  level: "info" | "warning" | "error";
  text: string;
  action?: { label: string; command: string };
}

export interface State {
  ready: boolean;
  /** 2 once the host answered `hello` with `init`: queue, tool cancel and blobs are available. */
  hostProtocol: 1 | 2;
  agents: AgentDescriptor[];
  activeAgentId: string | null;
  pendingAgentId?: string;
  connection: { status: ConnectionStatus; detail?: string; protocol?: ProtocolVersion };
  authMethods: AuthMethodInfo[];
  /** The bound session as the composer reads it. */
  session: SessionMeta | null;
  /** Drives busy and the working indicator; `unknown` counts as busy. */
  sessionState: SessionState;
  /** A cancel got no idle in time; the composer unlocks. */
  unresponsive: boolean;
  threads: ThreadMeta[];
  activeThreadId?: string;
  nativeSessions: SessionSummary[];
  threadsScope: "workspace" | "all";
  threadsImport: boolean;
  showCost: boolean;
  canLoadSession: boolean;
  canListSessions: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  notices: Notice[];
  attachments: Attachment[];
  editorContext?: EditorContext;
  editorContextEnabled: boolean;
  mentionResults: MentionResult[];
  workspace?: WorkspaceInfo;
  prefs: Record<string, unknown>;
  /** Threads working or finished off screen. */
  activity: ThreadActivity[];
  /** Model lists of installed agents, for the model picker. */
  agentModels: AgentModels[];
  queue: QueueItem[];
  /** Background work as last reported; null when not reported. */
  background: BackgroundItem[] | null;
  /** Text for the polite live region; `n` makes a repeat announce again. */
  announcement: { text: string; n: number } | null;
}

export type Field = keyof State;

const state: State = {
  ready: false,
  hostProtocol: 1,
  agents: [],
  activeAgentId: null,
  connection: { status: "disconnected" },
  authMethods: [],
  session: null,
  sessionState: "idle",
  unresponsive: false,
  threads: [],
  nativeSessions: [],
  threadsScope: "workspace",
  threadsImport: true,
  showCost: false,
  canLoadSession: false,
  canListSessions: false,
  notices: [],
  attachments: [],
  editorContextEnabled: true,
  mentionResults: [],
  prefs: {},
  activity: [],
  agentModels: [],
  queue: [],
  background: null,
  announcement: null,
};

/* ================= notification ================= */

type Listener = () => void;
const topics = new Map<string, Set<Listener>>();
const anyListeners = new Set<Listener>();
const dirty = new Set<string>();
let frame: number | ReturnType<typeof setTimeout> | null = null;

const raf: (cb: () => void) => number | ReturnType<typeof setTimeout> =
  typeof requestAnimationFrame === "function" ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 0);

function emit(topic: string): void {
  dirty.add(topic);
  frame ??= raf(flush);
}

/** Tell listeners about everything changed since the last frame. Runs once per frame. */
export function flush(): void {
  frame = null;
  if (!dirty.size) return;
  const called = new Set<Listener>();
  const topicsNow = [...dirty];
  dirty.clear();
  for (const t of topicsNow) {
    const ls = topics.get(t);
    if (ls) for (const l of ls) called.add(l);
  }
  for (const l of anyListeners) called.add(l);
  for (const l of called) l();
}

function listen(topic: string, l: Listener): () => void {
  let set = topics.get(topic);
  if (!set) topics.set(topic, (set = new Set()));
  set.add(l);
  return () => {
    set.delete(l);
    if (!set.size) topics.delete(topic);
  };
}

/** Called once per frame in which anything changed (bench, tests). */
export function subscribe(fn: Listener): () => void {
  anyListeners.add(fn);
  return () => anyListeners.delete(fn);
}

function set<K extends Field>(field: K, value: State[K]): void {
  if (Object.is(state[field], value)) return;
  state[field] = value;
  emit(field);
}

function patch(p: Partial<State>): void {
  for (const k of Object.keys(p) as Field[]) set(k, p[k] as never);
}

/* ================= transcripts ================= */

interface Transcript {
  threadId: string;
  /** Last applied rev; -1 before any (and for 0.1.x hosts, which have none). */
  rev: number;
  keys: EntryKey[];
  map: Map<EntryKey, ViewEntry>;
  hasMore: boolean;
  /** A rev gap was seen; ops are dropped until the host resets the thread. */
  resyncing: boolean;
  pageRequested: boolean;
  /** Keys of `changes` entries, and a counter bumped when any of them changes. */
  changes: Set<EntryKey>;
  changesVersion: number;
}

const LEGACY_THREAD = "";
const transcripts = new Map<string, Transcript>();
let bound = LEGACY_THREAD;

function transcript(threadId: string): Transcript {
  let t = transcripts.get(threadId);
  if (!t) {
    t = {
      threadId,
      rev: -1,
      keys: [],
      map: new Map(),
      hasMore: false,
      resyncing: false,
      pageRequested: false,
      changes: new Set(),
      changesVersion: 0,
    };
    transcripts.set(threadId, t);
  }
  return t;
}

const entryTopic = (t: Transcript, key: EntryKey) => `e:${t.threadId}\u0000${key}`;
const keysTopic = (t: Transcript) => `k:${t.threadId}`;
const changesTopic = (t: Transcript) => `c:${t.threadId}`;

function bind(threadId: string): void {
  if (bound === threadId) return;
  bound = threadId;
  emit("bound");
}

function isPendingPermission(e: Entry | undefined): e is Extract<Entry, { kind: "permission" }> {
  return !!e && e.kind === "permission" && !e.outcome;
}

function put(t: Transcript, entry: ViewEntry, keys: { list: EntryKey[] | null }): void {
  const prev = t.map.get(entry.key);
  if (!prev) {
    keys.list ??= t.keys.slice();
    keys.list.push(entry.key);
  }
  t.map.set(entry.key, entry);
  emit(entryTopic(t, entry.key));
  if (entry.kind === "changes" || prev?.kind === "changes") touchChanges(t, entry.key, entry.kind === "changes");
  if (t.threadId === bound && isPendingPermission(entry) && !isPendingPermission(prev)) {
    announce(`Permission required: ${entry.title}`);
  }
}

type ChangesEntry = Extract<ViewEntry, { kind: "changes" }>;
const changesLists = new WeakMap<Transcript, { version: number; list: ChangesEntry[] }>();

/** The thread's `changes` entries in order; rebuilt only after one of them changed. */
function changesList(t: Transcript): ChangesEntry[] {
  const hit = changesLists.get(t);
  if (hit && hit.version === t.changesVersion) return hit.list;
  const list: ChangesEntry[] = [];
  for (const k of t.keys) {
    if (!t.changes.has(k)) continue;
    const e = t.map.get(k);
    if (e?.kind === "changes") list.push(e);
  }
  changesLists.set(t, { version: t.changesVersion, list });
  return list;
}

function touchChanges(t: Transcript, key: EntryKey, present: boolean): void {
  if (present) t.changes.add(key);
  else t.changes.delete(key);
  t.changesVersion++;
  emit(changesTopic(t));
}

function applyOp(t: Transcript, op: TxOp, keys: { list: EntryKey[] | null }): void {
  switch (op.op) {
    case "upsert":
      put(t, op.entry, keys);
      return;
    case "append": {
      const e = t.map.get(op.key);
      if (!e || !("parts" in e)) return;
      const parts = e.parts.slice();
      const p = parts[op.part];
      if (p?.type === "text") parts[op.part] = { type: "text", text: p.text + op.text };
      else if (op.part === parts.length) parts.push({ type: "text", text: op.text });
      else return;
      put(t, { ...e, parts } as ViewEntry, keys);
      return;
    }
    case "push": {
      const e = t.map.get(op.key);
      if (!e) return;
      if (op.field === "parts" && "parts" in e) put(t, { ...e, parts: [...e.parts, op.item] } as ViewEntry, keys);
      else if (op.field === "content" && e.kind === "tool_call") put(t, { ...e, content: [...e.content, op.item] }, keys);
      return;
    }
    case "patch": {
      const e = t.map.get(op.key);
      if (!e) return;
      put(t, { ...e, ...op.fields, kind: e.kind, key: e.key } as ViewEntry, keys);
      return;
    }
    case "remove": {
      const e = t.map.get(op.key);
      if (!e) return;
      t.map.delete(op.key);
      keys.list = (keys.list ?? t.keys).filter((k) => k !== op.key);
      emit(entryTopic(t, op.key));
      if (e.kind === "changes") touchChanges(t, op.key, false);
      return;
    }
  }
}

function applyOps(t: Transcript, ops: readonly TxOp[]): void {
  const keys = { list: null as EntryKey[] | null };
  for (const op of ops) applyOp(t, op, keys);
  if (keys.list) {
    t.keys = keys.list;
    emit(keysTopic(t));
  }
}

function reset(t: Transcript, entries: readonly ViewEntry[], hasMore: boolean, rev: number): void {
  for (const k of t.keys) emit(entryTopic(t, k));
  t.map = new Map();
  t.keys = [];
  t.changes = new Set();
  t.changesVersion++;
  emit(changesTopic(t));
  t.rev = rev;
  t.hasMore = hasMore;
  t.resyncing = false;
  t.pageRequested = false;
  const keys = { list: [] as EntryKey[] };
  for (const e of entries) {
    if (!t.map.has(e.key)) keys.list.push(e.key);
    t.map.set(e.key, e);
    if (e.kind === "changes") t.changes.add(e.key);
  }
  t.keys = keys.list;
  emit(keysTopic(t));
}

function txOps(threadId: string, rev: number, ops: readonly TxOp[]): void {
  const t = transcript(threadId);
  if (t.resyncing || rev <= t.rev) return;
  if (t.rev >= 0 && rev > t.rev + 1) {
    // A batch went missing: ask for the thread again and drop ops until it comes.
    t.resyncing = true;
    post({ type: "tx.resync", threadId, fromRev: t.rev });
    return;
  }
  t.rev = rev;
  applyOps(t, ops);
}

function txPage(threadId: string, entries: readonly Entry[], hasMore: boolean): void {
  const t = transcript(threadId);
  t.pageRequested = false;
  t.hasMore = hasMore;
  const older: EntryKey[] = [];
  for (const e of entries) {
    if (t.map.has(e.key)) continue;
    t.map.set(e.key, e);
    older.push(e.key);
    if (e.kind === "changes") touchChanges(t, e.key, true);
  }
  t.keys = older.concat(t.keys);
  emit(keysTopic(t));
}

/** Ask the host for older entries of the bound thread (0.2.0 hosts; once at a time). */
export function loadOlder(limit = 50): void {
  const t = transcript(bound);
  if (state.hostProtocol !== 2 || !t.hasMore || t.pageRequested || !t.keys.length) return;
  t.pageRequested = true;
  post({ type: "tx.page", threadId: t.threadId, beforeKey: t.keys[0], limit });
}

/* ================= terminals ================= */

export interface TerminalView {
  terminalId: string;
  /** The output kept; `start` is the offset of its first character in the full output. */
  output: string;
  start: number;
  /** Earlier output was dropped, by the host or here. */
  truncated: boolean;
  command?: string;
  cwd?: string;
  exit?: { code?: number | null; signal?: string | null };
  /** The host can reveal it as a VS Code terminal. */
  live: boolean;
}

const terminals = new Map<string, TerminalView>();
const MAX_TERMINAL_CHARS = 256 * 1024;
const MAX_TERMINALS = 50;

function putTerminal(t: TerminalView): void {
  terminals.delete(t.terminalId);
  terminals.set(t.terminalId, t);
  if (terminals.size > MAX_TERMINALS) terminals.delete(terminals.keys().next().value as string);
  emit(`t:${t.terminalId}`);
}

function emptyTerminal(terminalId: string): TerminalView {
  return { terminalId, output: "", start: 0, truncated: false, live: false };
}

function termAppend(terminalId: string, offset: number, text: string): void {
  const t = terminals.get(terminalId) ?? emptyTerminal(terminalId);
  const end = t.start + t.output.length;
  let output = t.output;
  let start = t.start;
  let truncated = t.truncated;
  if (offset + text.length <= end) return;
  if (offset > end) {
    // Output was skipped (the host trimmed it): keep what we have and mark the gap.
    output += text;
    truncated = true;
    start = offset + text.length - output.length;
  } else {
    output += text.slice(end - offset);
  }
  if (output.length > MAX_TERMINAL_CHARS) {
    const cut = output.length - MAX_TERMINAL_CHARS;
    output = output.slice(cut);
    start += cut;
    truncated = true;
  }
  putTerminal({ ...t, output, start, truncated });
}

/* ================= requests ================= */

export interface RequestResult {
  ok: boolean;
  error?: string;
  data?: unknown;
}

const waiters = new Map<string, (r: RequestResult) => void>();
let requestSeq = 0;

export function newRequestId(): string {
  return `r${Date.now().toString(36)}-${++requestSeq}`;
}

/** Wait for the one `result` of `requestId`. Returns an unsubscribe; a late result after it is dropped. */
export function onResult(requestId: string, cb: (r: RequestResult) => void): () => void {
  waiters.set(requestId, cb);
  return () => {
    if (waiters.get(requestId) === cb) waiters.delete(requestId);
  };
}

function settle(requestId: string, r: RequestResult): void {
  const cb = waiters.get(requestId);
  // Unknown ids are stale or duplicate results.
  if (!cb) return;
  waiters.delete(requestId);
  cb(r);
}

/** Send a request and wait for its result. */
export function request(msg: ViewMsg & { requestId?: string }): Promise<RequestResult> {
  const requestId = msg.requestId ?? newRequestId();
  return new Promise((resolve) => {
    onResult(requestId, resolve);
    post({ ...msg, requestId } as ViewMsg);
  });
}

/** 0.1.x name: resolves once the host accepts or rejects a sendPrompt carrying requestId. */
export function onPromptAck(requestId: string, cb: (ok: boolean, reason?: string) => void): () => void {
  return onResult(requestId, (r) => cb(r.ok, r.error));
}

/* ---------- blobs ---------- */

const blobs = new Map<string, BlobValue>();
const blobRequests = new Map<string, Promise<BlobValue>>();

/** Out-of-line content: diff bodies from the host, or 0.1.x inline diffs kept here. */
export function getBlob(ref: BlobRef): Promise<BlobValue> {
  const local = localBlob(ref) ?? blobs.get(ref.id);
  if (local) return Promise.resolve(local);
  // A 0.1.x diff dropped from the local store: the host has no copy to ask for.
  if (ref.id.startsWith(LOCAL_BLOB_PREFIX)) return Promise.reject(new Error("This diff is no longer available."));
  let p = blobRequests.get(ref.id);
  if (!p) {
    p = request({ type: "blob.get", ref, requestId: newRequestId() }).then((r) => {
      blobRequests.delete(ref.id);
      if (!r.ok || typeof r.data !== "string") throw new Error(r.error ?? "Couldn't load the diff.");
      const v: BlobValue = { kind: "patch", text: r.data };
      blobs.set(ref.id, v);
      if (blobs.size > 50) blobs.delete(blobs.keys().next().value as string);
      return v;
    });
    blobRequests.set(ref.id, p);
  }
  return p;
}

/* ================= notices and announcements ================= */

let noticeId = 0;
let announceSeq = 0;

function notice(level: Notice["level"], text: string, action?: Notice["action"]): void {
  const n: Notice = { id: ++noticeId, level, text, action };
  set("notices", [...state.notices.slice(-4), n]);
  if (level !== "error") setTimeout(() => dismissNotice(n.id), 8000);
}

export function dismissNotice(id: number): void {
  if (state.notices.some((n) => n.id === id)) set("notices", state.notices.filter((n) => n.id !== id));
}

/** Say something in the polite live region (never streamed text). */
export function announce(text: string): void {
  set("announcement", { text, n: ++announceSeq });
}

function setSessionState(s: SessionState): void {
  const was = state.sessionState;
  set("sessionState", s);
  if (was !== "idle" && s === "idle") announce("Agent finished");
}

/* ================= 0.2.0 messages ================= */

let viewId = "";
let lastSeq = -1;

function applySlice<K extends SliceName>(slice: K, value: HostState[K]): void {
  const v = value as HostState[SliceName];
  switch (slice) {
    case "connection": {
      const c = v as HostState["connection"];
      patch({
        connection: { status: c.status, detail: c.detail, protocol: c.protocol },
        authMethods: c.authMethods.map(authMethodInfo),
        activeAgentId: c.agentId ?? state.activeAgentId,
      });
      return;
    }
    case "agents": {
      const a = v as HostState["agents"];
      patch({ agents: a.list, activeAgentId: a.activeAgentId, pendingAgentId: a.pendingAgentId });
      return;
    }
    case "threads": {
      const t = v as HostState["threads"];
      patch({
        threads: t.list,
        activeThreadId: t.activeThreadId,
        threadsScope: t.scope,
        threadsImport: t.importFromAgents,
        nativeSessions: t.nativeSessions,
      });
      return;
    }
    case "session": {
      const s = v as HostState["session"];
      patch({ session: s ? sessionMeta(s) : null, unresponsive: !!s?.unresponsive });
      setSessionState(s?.state ?? "idle");
      return;
    }
    case "models":
      set("agentModels", v as HostState["models"]);
      return;
    case "activity":
      set("activity", v as HostState["activity"]);
      return;
    case "workspace":
      set("workspace", (v as HostState["workspace"]) ?? undefined);
      return;
    case "prefs": {
      const p = v as HostState["prefs"];
      patch({ prefs: p.values, showCost: p.showCost });
      return;
    }
    case "caps": {
      const c = v as HostState["caps"];
      patch({
        promptCapabilities: c ? { image: c.image, audio: c.audio, embeddedContext: c.embeddedContext } : undefined,
        canLoadSession: !!c?.resume,
        canListSessions: !!c?.list,
      });
      return;
    }
    case "queue":
      set("queue", v as HostState["queue"]);
      return;
    case "background":
      set("background", v as HostState["background"]);
      return;
    case "editor": {
      const e = v as HostState["editor"];
      patch({ editorContext: e.context, editorContextEnabled: e.enabled });
      return;
    }
  }
}

function hostMessage(m: HostMsg): void {
  switch (m.type) {
    case "init": {
      if (m.viewId !== viewId) return;
      lastSeq = m.seq;
      set("hostProtocol", 2);
      for (const k of Object.keys(m.state) as SliceName[]) applySlice(k, m.state[k]);
      if (m.tx) {
        reset(transcript(m.tx.threadId), m.tx.entries, m.tx.hasMore, m.tx.rev);
        bind(m.tx.threadId);
      }
      set("ready", true);
      return;
    }
    case "state.patch":
      if (m.seq <= lastSeq) return;
      lastSeq = m.seq;
      applySlice(m.slice, m.value);
      return;
    case "tx.ops":
      txOps(m.threadId, m.rev, m.ops);
      return;
    case "tx.reset":
      reset(transcript(m.threadId), m.entries, m.hasMore, m.rev);
      bind(m.threadId);
      return;
    case "tx.page":
      txPage(m.threadId, m.entries, m.hasMore);
      return;
    case "term.append":
      termAppend(m.terminalId, m.offset, m.text);
      return;
    case "term.state": {
      const t = terminals.get(m.terminalId) ?? emptyTerminal(m.terminalId);
      putTerminal({
        ...t,
        command: m.command ?? t.command,
        cwd: m.cwd ?? t.cwd,
        exit: m.exit ?? t.exit,
        live: !m.exit,
      });
      return;
    }
    case "result":
      settle(m.requestId, { ok: m.ok, error: m.error, data: m.data });
      return;
    case "notice":
      notice(m.level, m.text, m.action);
      return;
  }
}

/* ================= 0.1.x messages ================= */

/* 0.1.x tool calls carry terminal output inline; it seeds the terminal until a snapshot arrives. */
function seedTerminals(entries: readonly ChatEntry[]): void {
  for (const e of entries) {
    if (e.kind !== "tool") continue;
    for (const c of e.tool.content ?? []) {
      if (c.type !== "terminal" || c.output === undefined || terminals.has(c.terminalId)) continue;
      putTerminal({
        ...emptyTerminal(c.terminalId),
        output: c.output,
        truncated: !!c.truncated,
        exit: c.exitStatus ? { code: c.exitStatus.exitCode, signal: c.exitStatus.signal } : undefined,
      });
    }
  }
}

function legacyMessage(m: LegacyHostMessage): void {
  const t = transcript(LEGACY_THREAD);
  switch (m.type) {
    case "terminalOutput": {
      const prev = terminals.get(m.terminalId);
      putTerminal({
        ...(prev ?? emptyTerminal(m.terminalId)),
        output: m.output,
        start: 0,
        truncated: m.truncated,
        exit: m.exitStatus ? { code: m.exitStatus.exitCode, signal: m.exitStatus.signal } : undefined,
        live: m.live,
      });
      return;
    }
    case "snapshot": {
      const p = m.payload;
      patch({
        agents: p.agents,
        activeAgentId: p.activeAgentId ?? null,
        connection: p.connection,
        authMethods: p.authMethods ?? [],
        session: p.session ?? null,
        threads: p.threads ?? [],
        nativeSessions: p.nativeSessions ?? [],
        activeThreadId: p.activeThreadId,
        threadsScope: p.threadsScope ?? "workspace",
        threadsImport: p.threadsImport ?? true,
        showCost: p.showCost ?? false,
        pendingAgentId: p.pendingAgentId,
        canLoadSession: p.canLoadSession,
        canListSessions: p.canListSessions,
        promptCapabilities: p.promptCapabilities,
        workspace: p.workspace,
        prefs: p.prefs ?? {},
        activity: p.activity ?? state.activity,
        agentModels: p.agentModels ?? state.agentModels,
      });
      setSessionState(p.session?.busy ? "running" : "idle");
      if (p.entries) {
        seedTerminals(p.entries);
        reset(t, p.entries.map(legacyEntry), false, -1);
      }
      set("ready", true);
      return;
    }
    case "session":
      set("session", m.session);
      setSessionState(m.session?.busy ? "running" : "idle");
      return;
    case "entryUpsert":
      seedTerminals([m.entry]);
      applyOps(t, [{ op: "upsert", entry: legacyEntry(m.entry) }]);
      return;
    case "entriesReplace":
      seedTerminals(m.entries);
      reset(t, m.entries.map(legacyEntry), false, -1);
      return;
    case "entryAppend":
      applyOps(t, [{ op: "append", key: m.entryId, part: m.partIndex, text: m.text }]);
      return;
    case "threadActivity":
      set("activity", m.activity);
      return;
    case "agentModels":
      set("agentModels", m.agentModels);
      return;
    case "agents":
      patch({
        agents: m.agents,
        activeAgentId: m.activeAgentId === undefined ? state.activeAgentId : m.activeAgentId,
        nativeSessions:
          m.activeAgentId === undefined || m.activeAgentId === state.activeAgentId ? state.nativeSessions : [],
      });
      return;
    case "threads":
      patch({ threads: m.threads, activeThreadId: m.activeThreadId ?? state.activeThreadId });
      return;
    case "nativeSessions":
      if (m.agentId === state.activeAgentId) set("nativeSessions", m.sessions);
      return;
    case "busy":
      if (state.session && state.session.sessionId === m.sessionId) {
        set("session", { ...state.session, busy: m.busy });
        setSessionState(m.busy ? "running" : "idle");
      }
      return;
    case "toast":
      notice(m.level, m.text);
      return;
    case "attachment":
      set("attachments", [...state.attachments, m.attachment]);
      return;
    case "focusComposer":
      window.dispatchEvent(new CustomEvent("acp:focus-composer"));
      return;
    case "connection":
      set("connection", { status: m.status, detail: m.detail, protocol: state.connection.protocol });
      return;
    case "workspace":
      set("workspace", m.workspace);
      return;
    case "editorContext":
      patch({ editorContext: m.context, editorContextEnabled: m.enabled });
      return;
    case "fileContext":
      set(
        "attachments",
        state.attachments.map((a) => (a.uri === m.uri ? { ...a, fileContext: m.context } : a)),
      );
      return;
    case "mentionResults":
      set("mentionResults", m.results);
      return;
    case "promptAccepted":
      settle(m.requestId, { ok: true });
      return;
    case "promptRejected":
      settle(m.requestId, { ok: false, error: m.reason });
      return;
    case "openCatalog":
    case "openHistory":
    case "closeView":
      // Routing messages; App listens for them.
      return;
  }
}

const HOST_TYPES = new Set<string>([
  "init",
  "state.patch",
  "tx.ops",
  "tx.reset",
  "tx.page",
  "term.append",
  "term.state",
  "result",
  "notice",
]);

export function handleHostMessage(m: HostMsg | LegacyHostMessage): void {
  if (!m || typeof m !== "object" || typeof m.type !== "string") return;
  if (HOST_TYPES.has(m.type)) hostMessage(m as HostMsg);
  else legacyMessage(m as LegacyHostMessage);
}

/* ================= local actions ================= */

/* Keyed prefs persisted host-side, delivered with the state. */
export function getPref<T>(key: string, fallback: T): T {
  return (state.prefs[key] as T | undefined) ?? fallback;
}

export function setPref(key: string, value: unknown): void {
  set("prefs", { ...state.prefs, [key]: value });
  post({ type: "setPref", key, value });
}

export function removeAttachment(uri: string): void {
  set("attachments", state.attachments.filter((a) => a.uri !== uri));
}

export function addAttachment(att: Attachment): void {
  if (
    state.attachments.some(
      (a) => a.uri === att.uri && a.range?.startLine === att.range?.startLine && a.range?.endLine === att.range?.endLine,
    )
  )
    return;
  set("attachments", [...state.attachments, att]);
}

export function mentionSearch(query: string): void {
  post({ type: "mentionSearch", query });
}

export function attachUris(uris: string[]): void {
  post({ type: "attachUris", uris });
}

export function clearAttachments(): void {
  set("attachments", []);
}

/** Remove exactly the submitted set (attachments added since submission stay). */
export function removeAttachments(atts: Attachment[]): void {
  const same = (a: Attachment, b: Attachment) =>
    a.uri === b.uri && a.range?.startLine === b.range?.startLine && a.range?.endLine === b.range?.endLine;
  const pending = new Set(atts);
  set(
    "attachments",
    state.attachments.filter((a) => {
      for (const b of pending) {
        if (same(a, b)) {
          pending.delete(b);
          return false;
        }
      }
      return true;
    }),
  );
}

/* ================= reading ================= */

/** Whether the bound session is working: anything but idle, so `unknown` counts. */
export function isBusy(s: Pick<State, "sessionState" | "unresponsive">): boolean {
  return s.sessionState !== "idle" && !s.unresponsive;
}

type StateView = State & { readonly entries: ViewEntry[]; readonly boundThreadId: string };

/* Reads through to `state`; `entries` is built on each read. */
const view = Object.create(state) as StateView;
Object.defineProperties(view, {
  entries: {
    get(): ViewEntry[] {
      const t = transcript(bound);
      return t.keys.map((k) => t.map.get(k)!);
    },
  },
  boundThreadId: { get: () => bound },
});

/**
 * The state, without subscribing. `entries` (the bound thread in order) is
 * for tests and the bench; components subscribe to fields and entries.
 */
export function getState(): StateView {
  return view;
}

/** An entry of the bound thread, without subscribing. */
export function peekEntry(key: EntryKey): ViewEntry | undefined {
  return transcript(bound).map.get(key);
}

/** The bound thread's keys, without subscribing. */
export function peekKeys(): readonly EntryKey[] {
  return transcript(bound).keys;
}

export function peekTerminal(id: string): TerminalView | undefined {
  return terminals.get(id);
}

/* ================= hooks ================= */

/**
 * Subscribe to a few fields. The component re-renders when one of them
 * changes identity, at most once per frame.
 */
export function useStore<K extends Field>(...fields: K[]): Pick<State, K> {
  const cache = useRef<Pick<State, K> | null>(null);
  const sig = fields.join(",");
  const sub = useCallback(
    (cb: Listener) => {
      const offs = sig.split(",").map((f) => listen(f, cb));
      return () => offs.forEach((off) => off());
    },
    [sig],
  );
  const read = (): Pick<State, K> => {
    const prev = cache.current;
    if (prev && fields.every((f) => Object.is(prev[f], state[f]))) return prev;
    const next = {} as Pick<State, K>;
    for (const f of fields) next[f] = state[f];
    cache.current = next;
    return next;
  };
  return useSyncExternalStore(sub, read);
}

function useTopic<T>(topic: string, read: () => T): T {
  const sub = useCallback((cb: Listener) => listen(topic, cb), [topic]);
  return useSyncExternalStore(sub, read);
}

/** The bound thread id; changes when the view switches threads. */
export function useBoundThread(): string {
  return useTopic("bound", () => bound);
}

/** The bound thread's ordered keys. Changes only on insert, remove and reset. */
export function useEntryKeys(): { threadId: string; keys: readonly EntryKey[]; hasMore: boolean } {
  const threadId = useBoundThread();
  const t = transcript(threadId);
  const keys = useTopic(keysTopic(t), () => t.keys);
  return { threadId, keys, hasMore: t.hasMore };
}

/** One entry of the bound thread. Re-renders only when that entry changes. */
export function useEntry(threadId: string, key: EntryKey): ViewEntry | undefined {
  const t = transcript(threadId);
  return useTopic(entryTopic(t, key), () => t.map.get(key));
}

/** The `changes` entries of the bound thread; recomputed only when one of them changes. */
export function useChangesEntries(): Extract<ViewEntry, { kind: "changes" }>[] {
  const threadId = useBoundThread();
  const t = transcript(threadId);
  return useTopic(changesTopic(t), () => changesList(t));
}

export function useTerminal(id: string): TerminalView | undefined {
  return useTopic(`t:${id}`, () => terminals.get(id));
}

/* ================= start ================= */

function startView(): void {
  const saved = api.getState() as { viewId?: string } | undefined;
  viewId = saved?.viewId ?? `view-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  api.setState({ ...(saved ?? {}), viewId });
  window.addEventListener("message", (e: MessageEvent) => handleHostMessage(e.data as HostMsg | LegacyHostMessage));
  // A 0.2.0 host answers hello with init; a 0.1.x host only knows ready.
  post({ type: "hello", protocol: 2, viewId });
  post({ type: "ready" });
}

startView();
