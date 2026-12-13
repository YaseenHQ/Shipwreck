/**
 * Ports between packages. The engine (WP2) consumes them; WP4, WP5 and WP6
 * implement them; the host (WP7) composes them.
 *
 * Types only; no "vscode" import (lint-enforced). VS Code specifics stay
 * behind these interfaces.
 */

import type { EditorContext, ThreadMeta } from "../types";
import type { AgentCaps, AuthMethod, McpServerSpec } from "./agent";
import type {
  BlobRef,
  ChangedFile,
  DiffContent,
  Disposable,
  Entry,
  EntryKey,
  Event,
  ProtocolVersion,
  QueueItem,
} from "./domain";
import type { TxOp } from "./view";

/* ================= time ================= */

/** Injectable time source, so timeouts and backoff run under fake timers. */
export interface Clock {
  now(): number;
  /** Runs `cb` once after `ms`; disposing cancels it. */
  setTimeout(cb: () => void, ms: number): Disposable;
}

/* ================= change tracking (WP4) ================= */

/** Returned by `begin`; the engine awaits it before sending the prompt. */
export interface Fence {
  turnId: string;
}

export type RevertResult =
  /** The user edited some of these files in the editor during the turn; ask before discarding. */
  | { status: "confirm"; editorEdited: string[] }
  | { status: "done"; reverted: string[]; failed: { path: string; error: string }[] };

export interface ChangeTrackerPort {
  /** Start of a turn over `roots` (cwd plus additional directories). Resolves within 50 ms. */
  begin(sessionId: string, roots: string[]): Promise<Fence>;
  /**
   * Paths this session touched (tool locations, diff paths, its terminals' cwd).
   * `readOnly` (a read or search tool) does not count as a possible write for
   * the concurrent-edit check of other chats.
   */
  touch(sessionId: string, paths: string[], readOnly?: boolean): void;
  /** v1 `fs/write_text_file` is about to write `path`; record its before-image. */
  beforeWrite(sessionId: string, path: string): Promise<void>;
  /**
   * Ingest a structured diff as whole-file records. The patch body is stored
   * as a blob; stats are computed once here.
   */
  ingestDiff(
    sessionId: string,
    diff: DiffContent,
  ): Promise<{ patchRef?: BlobRef; stats: { add: number; del: number } }>;
  /** End of a turn: the attributed file list for the `changes` entry. */
  finish(sessionId: string, turnId: string): Promise<ChangedFile[]>;
  /** Open the turns' changes in the multi-file diff editor (`path`: just that file). */
  review(threadId: string, turnIds: string[], path?: string): Promise<void>;
  /** Byte-exact restore of the before-images. Files attributed to `other` are left alone. */
  revert(
    threadId: string,
    turnIds: string[],
    o?: { path?: string; discardEditorEdits?: boolean },
  ): Promise<RevertResult>;
  /** Accept the changes; they leave the pending set. */
  keep(threadId: string, turnIds: string[], path?: string): Promise<void>;
  /** Record the session's turns under `threadId` (begin/finish are keyed by session, review/revert by thread). */
  bindThread?(sessionId: string, threadId: string): void;
  /** Put back what `revert` undid. */
  redo?(threadId: string, turnIds: string[], path?: string): Promise<RevertResult>;
  /** Open the folders' stores ahead of the first turn, so the full scan is not on the send path. */
  prepare?(roots: string[]): Promise<void>;
  /** Drop the thread's change records. */
  deleteThread?(threadId: string): Promise<void>;
}

/* ================= thread storage (WP4) ================= */

export interface EntryPage {
  /** Oldest first. */
  entries: Entry[];
  hasMore: boolean;
}

export interface ThreadStorePort {
  /** Journal transcript ops. Throttled (at most 1 s behind while streaming); flushed on dispose. */
  append(threadId: string, ops: readonly TxOp[]): void;
  /** The last `n` entries. */
  loadTail(threadId: string, n: number): Promise<EntryPage>;
  /** Up to `n` entries before `beforeKey`. */
  loadPage(threadId: string, beforeKey: EntryKey, n: number): Promise<EntryPage>;

  listMeta(): ThreadMeta[];
  getMeta(threadId: string): ThreadMeta | undefined;
  /** Insert or replace. */
  putMeta(meta: ThreadMeta): void;
  updateMeta(threadId: string, patch: Partial<ThreadMeta>): void;
  /** Removes the thread, its journal, its blobs and its change records. */
  deleteThread(threadId: string): Promise<void>;

  saveQueue(threadId: string, items: QueueItem[]): void;
  loadQueue(threadId: string): Promise<QueueItem[]>;

  /** Content-addressed; storing the same bytes twice returns the same ref. */
  putBlob(data: string | Uint8Array, mimeType?: string): Promise<BlobRef>;
  getBlob(ref: BlobRef): Promise<Uint8Array | undefined>;

  flush(): Promise<void>;
  /** Keep a thread resident (live session or open view). */
  pin?(threadId: string): void;
  unpin?(threadId: string): void;
  /** Flush, then close open journal files. */
  dispose?(): Promise<void>;
}

/* ================= IDE services (WP5) ================= */

/** Line-anchored notes the user wrote for the agent, sent as one batch. */
export interface NoteBatch {
  /** The thread to attach to; the focused thread when omitted. */
  threadId?: string;
  notes: {
    uri: string;
    /** 1-based, inclusive. */
    range: { startLine: number; endLine: number };
    text: string;
    /** The code the note is anchored to, when available. */
    quote?: string;
  }[];
}

export interface FixRequest {
  uri: string;
  range: { startLine: number; endLine: number };
  diagnostics: { severity: "error" | "warning" | "info" | "hint"; message: string; source?: string; code?: string }[];
}

export interface IdeServicesPort {
  /** Resolves once the HTTP endpoint is bound (or will not be); await before the first `mcpServersFor`. */
  ready?(): Promise<void>;
  /**
   * The IDE MCP server for a session: http when `caps.mcpHttp` and the
   * `shipwreck.ide.mcpTransport` setting allow it, else stdio with an
   * absolute command when `caps.mcpStdio`, else none.
   */
  mcpServersFor(caps: AgentCaps, sessionId: string): McpServerSpec[];
  editorContext: {
    /** Track the editor only while a chat view is visible. */
    setActive(active: boolean): void;
    onDidChange: Event<EditorContext | undefined>;
    capture(): EditorContext | undefined;
  };
  onNotesSubmitted: Event<NoteBatch>;
  fixWithAgent: Event<FixRequest>;
}

/* ================= agent profiles (WP6) ================= */

/** What an agent version reported last time, so the UI renders before it starts. */
export interface AgentProfile {
  protocol: ProtocolVersion;
  caps: AgentCaps;
  authMethods: AuthMethod[];
  models?: {
    /** Config option that selects the model. */
    configId: string;
    values: { value: string; name: string; description?: string | null; group?: string }[];
    currentValue?: string;
    /** The model the user picked last; applied to new sessions. */
    preferredValue?: string;
  };
  checkedAt: number;
}

export interface ProfileCachePort {
  /** `key` is `agentId@version`. */
  get(key: string): AgentProfile | undefined;
  set(key: string, profile: AgentProfile): Promise<void>;
  /** Forget a profile, for example after a failed cached-v2 initialize. */
  delete(key: string): Promise<void>;
}
