/**
 * Extension host <-> webview message contract.
 *
 * Each webview (the sidebar view or an editor panel) is one view with a
 * `viewId`, bound to one thread. The sidebar follows the focused thread; a
 * panel is pinned to its thread.
 *
 * Rules:
 * - `init` goes only to the view that said `hello`. After it, only patches
 *   are sent; there are no full snapshots after join.
 * - `rev` is monotonic per thread. A view drops `rev <= last` and sends
 *   `tx.resync` on a gap.
 * - `seq` is monotonic per view across `init` and `state.patch`.
 * - Agents carry `iconUri` instead of inline SVG.
 * - Terminal output is append-only by offset; a tool entry holds only the
 *   terminalId.
 * - Every request with a `requestId` gets exactly one `result`; a view
 *   discards stale results.
 *
 * Until Phase C the legacy messages in src/types.ts stay valid in both
 * directions (`LegacyWebviewMessage`, `LegacyHostMessage`).
 *
 * Types only; no "vscode" import (lint-enforced).
 */

import type {
  AgentDescriptor,
  AgentModels,
  Attachment,
  ConnectionStatus,
  EditorContext,
  FileContext,
  MentionResult,
  HostMessage as LegacyHostMessage,
  SessionSummary as LegacySessionSummary,
  ThreadActivity,
  ThreadMeta,
  WebviewMessage as LegacyWebviewMessage,
  WorkspaceInfo,
} from "../types";
import type { AgentCaps, AuthMethod } from "./agent";
import type {
  BackgroundItem,
  BlobRef,
  ConfigOption,
  Entry,
  EntryKey,
  Part,
  ProtocolVersion,
  QueueItem,
  SessionState,
  SlashCommand,
  StopReason,
  ToolContentView,
  Usage,
} from "./domain";

export type { LegacyHostMessage, LegacyWebviewMessage };

/** Version of this view contract (not the ACP version). */
export type ViewProtocolVersion = 2;

/* ================= host state slices ================= */

export interface ConnectionSlice {
  agentId: string | null;
  status: ConnectionStatus;
  detail?: string;
  /** Negotiated ACP version, shown in the agent header; a v1 downgrade is never silent. */
  protocol?: ProtocolVersion;
  authMethods: AuthMethod[];
}

export interface AgentsSlice {
  list: AgentDescriptor[];
  activeAgentId: string | null;
  /** Agent picked to continue the open thread (handoff pending). */
  pendingAgentId?: string;
}

export interface ThreadsSlice {
  list: ThreadMeta[];
  activeThreadId?: string;
  scope: "workspace" | "all";
  importFromAgents: boolean;
  /** The active agent's own sessions, for import. */
  nativeSessions: LegacySessionSummary[];
}

/** The session of the thread this view is bound to. */
export interface SessionSlice {
  threadId: string;
  sessionId: string;
  agentId: string;
  /** Plain text. */
  title?: string | null;
  cwd: string;
  state: SessionState;
  stopReason?: StopReason | null;
  /** Set when a cancel got no idle in time: the composer unlocks and offers restart. */
  unresponsive?: boolean;
  configOptions: ConfigOption[];
  commands: SlashCommand[];
  usage?: Partial<Usage>;
  restored?: boolean;
  createdAt: number;
}

export interface PrefsSlice {
  values: Record<string, unknown>;
  showCost: boolean;
}

export interface EditorSlice {
  context?: EditorContext;
  enabled: boolean;
}

/** Slice name -> value. `session` is null when the bound thread has no live session. */
export interface HostState {
  connection: ConnectionSlice;
  agents: AgentsSlice;
  threads: ThreadsSlice;
  session: SessionSlice | null;
  models: AgentModels[];
  activity: ThreadActivity[];
  workspace: WorkspaceInfo | null;
  prefs: PrefsSlice;
  /** The bound session's agent caps, with its protocol. */
  caps: (AgentCaps & { protocol: ProtocolVersion }) | null;
  /** The bound thread's local prompt queue. */
  queue: QueueItem[];
  /** The bound session's background work as last reported; null when not reported. */
  background: BackgroundItem[] | null;
  editor: EditorSlice;
}

export type SliceName = keyof HostState;

/** A `state.patch` for one slice, typed by slice. */
export type StatePatch = {
  [K in SliceName]: { type: "state.patch"; seq: number; slice: K; value: HostState[K] };
}[SliceName];

/* ================= webview -> host ================= */

export type ViewMsg =
  /** Replaces the legacy `ready`. The host answers with `init` to this view only. */
  | { type: "hello"; protocol: ViewProtocolVersion; viewId: string }
  /** The view saw a rev gap; the host answers with `tx.reset`. */
  | { type: "tx.resync"; threadId: string; fromRev: number }
  /** Older entries before `beforeKey`; the host answers with `tx.page`. */
  | { type: "tx.page"; threadId: string; beforeKey: EntryKey; limit: number }
  /** Out-of-line data (diff bodies, large outputs); answered with `result` carrying the text. */
  | { type: "blob.get"; ref: BlobRef; requestId: string }
  | { type: "queue.add"; threadId: string; text: string; attachments?: Attachment[]; requestId?: string }
  | { type: "queue.edit"; threadId: string; itemId: string; text: string; attachments?: Attachment[]; requestId?: string }
  | { type: "queue.remove"; threadId: string; itemId: string; requestId?: string }
  /** On v2, send to the agent now even while it is busy (steering). */
  | { type: "queue.sendNow"; threadId: string; itemId: string; requestId?: string }
  /** Only while the entry's `canCancel` holds. */
  | { type: "tool.cancel"; threadId: string; toolCallId: string; requestId?: string }
  | { type: "terminal.cancel"; threadId: string; terminalId: string; requestId?: string }
  /** Stop one subagent (child session) while its roster entry's `canCancel` holds. */
  | { type: "subagent.cancel"; threadId: string; childSessionId: string; requestId?: string }
  /** Run a notice's `action.command`; only Shipwreck's own commands are accepted. */
  | { type: "command.run"; command: string; requestId?: string }
  /** The 0.1.x messages, now addressable. */
  | (LegacyWebviewMessage & { requestId?: string; threadId?: string });

/* ================= host -> webview ================= */

export type HostMsg =
  | {
      type: "init";
      protocol: ViewProtocolVersion;
      viewId: string;
      seq: number;
      state: HostState;
      /** The bound thread's tail. */
      tx?: { threadId: string; rev: number; entries: Entry[]; hasMore: boolean };
    }
  | StatePatch
  /** Transcript ops, batched once per frame per thread. */
  | { type: "tx.ops"; threadId: string; rev: number; ops: TxOp[] }
  /** Replace the view's entries for a thread (answer to `tx.resync`, or a thread switch). */
  | { type: "tx.reset"; threadId: string; rev: number; entries: Entry[]; hasMore: boolean }
  /** Answer to a `tx.page` request: entries before the requested key, oldest first. */
  | { type: "tx.page"; threadId: string; entries: Entry[]; hasMore: boolean }
  /** Append-only terminal output; `offset` is the character offset of `text` in the full output. */
  | { type: "term.append"; terminalId: string; offset: number; text: string }
  | {
      type: "term.state";
      terminalId: string;
      command?: string;
      cwd?: string;
      exit?: { code?: number | null; signal?: string | null };
    }
  | { type: "result"; requestId: string; ok: boolean; error?: string; data?: unknown }
  | { type: "notice"; level: "info" | "warning" | "error"; text: string; action?: { label: string; command: string } }
  /** Move the view to a screen, or focus the composer. */
  | { type: "ui"; action: "openCatalog" | "openHistory" | "closeView" | "focusComposer" }
  /** Attachments for the composer ("Add to chat", drops). */
  | { type: "attach"; attachments: Attachment[] }
  /** Badges for a file the composer shows (answer to `watchFiles`, then on change). */
  | { type: "fileContext"; uri: string; context: FileContext }
  /** Answer to `mentionSearch`. */
  | { type: "mentions"; results: MentionResult[] };

/** What a view may receive until Phase C removes the legacy messages. */
export type AnyHostMsg = HostMsg | LegacyHostMessage;

/* ================= transcript ops ================= */

/**
 * Transcript change. Ops are applied in order; producers never mutate a
 * published entry, so every op yields new objects.
 */
export type TxOp =
  /** Insert at the end, or replace the entry with the same key in place. */
  | { op: "upsert"; entry: Entry }
  /**
   * Append text to `parts[part]`, which must be a text part. `part` equal to
   * the parts length starts a new text part.
   */
  | { op: "append"; key: EntryKey; part: number; text: string }
  /** Append one non-text part to a message, or one content item to a tool call. */
  | { op: "push"; key: EntryKey; field: "parts"; item: Part }
  | { op: "push"; key: EntryKey; field: "content"; item: ToolContentView }
  /** Shallow field update; the kind and key never change. */
  | { op: "patch"; key: EntryKey; fields: Partial<Entry> }
  | { op: "remove"; key: EntryKey };
