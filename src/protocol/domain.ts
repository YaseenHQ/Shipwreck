/**
 * Protocol-neutral domain model: what the ACP layer (WP1) emits, what the
 * session engine (WP2) reduces, what storage (WP4) persists and what the
 * webview (WP3) renders.
 *
 * The model is shaped after ACP v2. v2 traffic passes through almost
 * unchanged; v1 traffic is upgraded into the same shapes by the v1 adapter.
 * Nothing here imports the ACP SDK, so an SDK bump cannot ripple past the
 * ACP layer.
 *
 * Types only: this module must not contain runtime code and must not import
 * "vscode" (lint-enforced).
 *
 * Spec references name pages under https://agentclientprotocol.com/protocol/v2/
 * (for example `v2/prompt-lifecycle`).
 */

import type { Attachment } from "../types";

/* ================= basics ================= */

/** ACP protocol version negotiated with an agent. */
export type ProtocolVersion = 1 | 2;

/** Something that can be released. Structurally compatible with VS Code's Disposable. */
export interface Disposable {
  dispose(): void;
}

/** Subscribe to a stream of values. Structurally compatible with VS Code's Event. */
export type Event<T> = (listener: (e: T) => void) => Disposable;

/**
 * Upsert patch. Per `v2/overview` ("omitted means unchanged, null means
 * clear"): an omitted key leaves the stored value as it is, `null` clears it
 * and any other value replaces it.
 */
export type Patch<T> = { [K in keyof T]?: T[K] | null };

/** Opaque, metadata-only extension map (`_meta`). Keys with no known meaning are ignored (`v2/extensibility`). */
export type Meta = Record<string, unknown>;

/* ================= session state ================= */

/**
 * Aggregate session state from `state_update` (`v2/prompt-lifecycle`).
 * - States are idempotent snapshots: a repeated `idle` is not a new completion.
 * - `unknown` MUST NOT be treated as idle; show it as generically busy.
 * - A new session starts `idle`; after resume the snapshot arrives before
 *   the response, and the client must not reset to idle on the response.
 * v1 has no state updates; the v1 adapter emits `running` when a prompt is
 * sent and `idle` with the v1 stopReason when the prompt response arrives.
 */
export type SessionState = "idle" | "running" | "requires_action" | "unknown";

/**
 * Known stop reasons. Unknown values are kept as strings. A missing or null
 * stopReason still means idle, but success cannot be inferred from it
 * (`v2/prompt-lifecycle`). `refusal` no longer means "remove the user's message".
 */
export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | "error"
  | (string & {});

/**
 * Work still running while a session reports a state (`state_update.background`).
 * An omitted list means "not reported": items must not be treated as finished
 * unless a list is reported (`v2/prompt-lifecycle`, background work).
 */
export type BackgroundItem =
  | { type: "terminal"; terminalId: string }
  | { type: "tool_call"; toolCallId: string }
  | { type: "subagent"; sessionId: string };

/* ================= content ================= */

/**
 * One content block (`v2/content`). Titles, names and hints elsewhere are
 * plain text; only `text` blocks of messages are Markdown.
 * `unsupported` stands in for a block type this client cannot render; the UI
 * shows a placeholder for it instead of dropping it (`v2/content`).
 */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string | null }
  | { type: "audio"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      title?: string | null;
      description?: string | null;
      mimeType?: string | null;
      size?: number | null;
    }
  | {
      type: "resource";
      uri: string;
      mimeType?: string | null;
      /** Text resources. */
      text?: string;
      /** Binary resources, base64. */
      blob?: string;
    }
  | { type: "unsupported"; originalType: string };

/** A file location. Paths are absolute in the agent's native syntax; lines are 1-based (`v2/overview`). */
export interface Location {
  path: string;
  /** 1-based; 0 is invalid and is dropped by the ACP layer (`v2/tool-calls`). */
  line?: number | null;
}

/* ================= messages ================= */

/** Message entities. IDs are unique per kind only, so consumers key on kind + id (`v2/prompt-lifecycle`, messages). */
export type MsgKind = "user" | "agent" | "thought";

/* ================= tool calls ================= */

/** `v2/tool-calls`. `cancelled` and `paused` are new in v2. The ACP layer maps an unknown status to `in_progress`. */
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled" | "paused";

/** Tool kinds (`v2/tool-calls`); unknown kinds are kept as strings. */
export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other"
  | (string & {});

/** One changed path of a structured diff (`v2/tool-calls`, diffs). */
export interface DiffChange {
  operation: "add" | "delete" | "modify" | "move" | "copy";
  /** Absolute path after the change. */
  path: string;
  /** Absolute source path for move and copy. */
  oldPath?: string | null;
  fileType?: "text" | "binary" | "directory" | "symlink" | (string & {}) | null;
  mimeType?: string | null;
}

/**
 * Structured diff. Clients MUST handle diffs without a patch (binary,
 * symlink, directory) and take paths from `changes`, not patch headers.
 * Patch paths are absolute with no `a/` or `b/` prefixes (`v2/tool-calls`).
 */
export interface DiffContent {
  changes: DiffChange[];
  patch?: { format: "git_patch"; text: string } | null;
  /**
   * v1 only: the single file's full text before and after, as v1 diffs carry
   * it. The v1 adapter fills `changes` (one `add` or `modify`) and this; it
   * never synthesizes a patch.
   */
  v1Text?: { path: string; oldText: string | null; newText: string };
}

/** One item of tool call content (`v2/tool-calls`). */
export type ToolContent =
  | { type: "content"; content: ContentBlock }
  | ({ type: "diff" } & DiffContent)
  /** Display-only reference; terminal state arrives as `terminal.update` / `terminal.chunk`. */
  | { type: "terminal"; terminalId: string }
  /** Reference to a child session (`v2/subagents`). */
  | { type: "session"; sessionId: string }
  | { type: "unsupported"; originalType: string };

/** Patchable fields of a tool call; carried as `Patch<ToolCallFields>` by `tool.upsert`. */
export interface ToolCallFields {
  /** Stable tool name, when the agent sends one. */
  name: string;
  /** Plain text, never Markdown (`v2/content`). */
  title: string;
  kind: ToolKind;
  status: ToolStatus;
  /** Replaces the whole list; `tool.content` appends one item instead. */
  content: ToolContent[];
  locations: Location[];
  rawInput: unknown;
  rawOutput: unknown;
  /** The item advertised `capabilities.cancel`: `tool_call/cancel` may be sent while this holds. */
  canCancel: boolean;
  /**
   * Top-level `_meta` is a key-level patch (`v2/tool-calls`): each key of the
   * value replaces that key, a null value deletes it, absent keys stay.
   */
  meta: Meta;
}

/* ================= terminals ================= */

/**
 * Agent-owned, display-only terminal state (`v2/terminals` via `terminal_update`).
 * There is no input; the only control is `terminal/cancel`.
 */
export interface TerminalFields {
  command: string;
  /** Absolute. */
  cwd: string;
  size: { cols: number; rows: number };
  exitStatus: { exitCode?: number | null; signal?: string | null };
  /** The terminal advertised `capabilities.cancel`. */
  canCancel: boolean;
}

/* ================= plans ================= */

export interface PlanItem {
  content: string;
  priority: "high" | "medium" | "low" | (string & {});
  status: "pending" | "in_progress" | "completed" | (string & {});
}

/** Each `plan_update` replaces the whole plan with that id (`v2/agent-plan`). */
export type PlanBody =
  | { type: "items"; items: PlanItem[] }
  | { type: "markdown"; markdown: string; path?: string | null };

/* ================= subagents ================= */

/**
 * Child session fields (`v2/subagents`). Children are baseline: the client
 * registers the child announced by `subagent_update`, attributes its
 * traffic to it and never drops it as an unknown session. It never prompts,
 * resumes or closes a child; `session/cancel` is allowed only while
 * `canCancel` holds. A child's cost is not added to its parent's.
 */
export interface SubagentFields {
  title: string;
  description: string;
  state: SessionState;
  stopReason: StopReason;
  cwd: string;
  canCancel: boolean;
}

/* ================= config, commands, usage ================= */

export interface ConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

/**
 * Session config option (`v2/session-config-options`). Lists are always
 * replaced as a whole. `thought_level` values are ordered low to high;
 * unknown categories are tolerated.
 */
export type ConfigOption = {
  configId: string;
  name: string;
  description?: string | null;
  category?: "mode" | "model" | "model_config" | "speed" | "thought_level" | (string & {}) | null;
} & (
  | {
      type: "select";
      currentValue: string;
      options: ConfigSelectOption[] | { groupId: string; name: string; options: ConfigSelectOption[] }[];
    }
  | { type: "boolean"; currentValue: boolean }
);

/** Slash command (`v2/slash-commands`). Only `type: "command"` entries become SlashCommands; others are dropped by the ACP layer. */
export interface SlashCommand {
  name: string;
  /** Plain text. */
  description: string;
  /** Plain text hint for the free-text input, when the command takes one. */
  inputHint?: string | null;
}

/** Context window and cost (`usage_update`), applied as a `Patch<Usage>`. */
export interface Usage {
  used: number;
  size: number;
  cost: { amount: number; currency: string };
}

/* ================= domain events (ACP layer -> engine) ================= */

/**
 * Everything the ACP layer reports about sessions.
 *
 * Ordering: events for one sessionId are delivered in wire order
 * (`v2/transports`, "apply a session's updates in the order received").
 * Child-session events carry the child's sessionId.
 */
export type DomainEvent =
  /**
   * Whole-message upsert (`user_message` / `agent_message` / `agent_thought`).
   * Omitted content means unchanged, null or [] clears, an array replaces.
   * An entity keeps the timeline position of its first update.
   */
  | { t: "message.upsert"; sessionId: string; kind: MsgKind; messageId: string; content?: ContentBlock[] | null }
  /**
   * One appended block. Chunks for different messages can interleave and a
   * new messageId does not end earlier messages. Adjacent text blocks join
   * without a separator.
   */
  | { t: "message.chunk"; sessionId: string; kind: MsgKind; messageId: string; block: ContentBlock }
  /** The first upsert of an id creates the call; later ones patch it. */
  | { t: "tool.upsert"; sessionId: string; toolCallId: string; patch: Patch<ToolCallFields> }
  /** `tool_call_content_chunk`: append one content item. */
  | { t: "tool.content"; sessionId: string; toolCallId: string; item: ToolContent }
  /** `terminal_update`. `output`, when present, is the full decoded output and replaces what is stored. */
  | { t: "terminal.update"; sessionId: string; terminalId: string; patch: Patch<TerminalFields>; output?: string }
  /**
   * `terminal_output_chunk`. Each chunk is base64 on its own; the ACP layer
   * decodes it with one streaming UTF-8 decoder per terminal, so text here
   * is always whole characters, and strips clipboard and query sequences.
   */
  | { t: "terminal.chunk"; sessionId: string; terminalId: string; text: string }
  /**
   * `state_update`. Failure after insertion is idle with stopReason "error"
   * plus `error`. `background` omitted means "not reported".
   */
  | {
      t: "state";
      sessionId: string;
      state: SessionState;
      stopReason?: StopReason | null;
      /** `data` is the agent's `error.data`, kept verbatim (O4). */
      error?: { code?: number; message: string; data?: unknown };
      background?: BackgroundItem[];
    }
  | { t: "plan.upsert"; sessionId: string; planId: string; body: PlanBody }
  /** Ignored by consumers for an unknown planId. */
  | { t: "plan.remove"; sessionId: string; planId: string }
  /** `subagent_update`: register or patch a child session of `parentSessionId`. */
  | { t: "subagent"; parentSessionId: string; childSessionId: string; patch: Patch<SubagentFields> }
  /**
   * `session_message`: a message between sessions. Shown as such, never as
   * a user message or an answer. Omitted content means unchanged.
   */
  | {
      t: "session.message";
      sessionId: string;
      messageId: string;
      from?: string | null;
      to?: string | null;
      content?: ContentBlock[] | null;
    }
  /** `session_message_chunk`: append one block to a session message. */
  | { t: "session.chunk"; sessionId: string; messageId: string; block: ContentBlock }
  /** Replaces the option list. Setup responses replace it too (`v2/session-setup`). */
  | { t: "config"; sessionId: string; options: ConfigOption[] }
  /** Replaces the command list; only `type: "command"` entries. */
  | { t: "commands"; sessionId: string; commands: SlashCommand[] }
  | { t: "usage"; sessionId: string; patch: Patch<Usage> }
  /** `session_info_update`. Titles are plain text. */
  | { t: "info"; sessionId: string; title?: string | null; updatedAt?: string | null }
  /** `notice`. `id` is assigned by the ACP layer (unique per session), since notices carry none. */
  | {
      t: "notice";
      sessionId: string;
      id: string;
      level: "info" | "warning" | "error";
      text: string;
      description?: string | null;
    }
  /** `compaction_update`. */
  | {
      t: "compaction";
      sessionId: string;
      compactionId: string;
      patch: Patch<{ status: "in_progress" | "completed" | "failed" | "cancelled" | (string & {}); summary: ContentBlock[]; error: string }>;
    }
  /** `compaction_summary_chunk`. */
  | { t: "compaction.chunk"; sessionId: string; compactionId: string; block: ContentBlock }
  /**
   * `replay_complete`: a replaying resume finished. A replay with neither
   * the marker nor a success response is truncated (`v2/session-setup`).
   */
  | { t: "replay.complete"; sessionId: string }
  /** `elicitation/complete` for a URL-mode elicitation. */
  | { t: "elicitation.complete"; sessionId?: string; elicitationId: string };

/* ================= transcript entries ================= */

/** `${kind}:${id}`. IDs are unique per kind only (spec), so the kind is part of the key. */
export type EntryKey = string;

/** A notice's button: runs a `shipwreck.*` command, passing `arg` when set. */
export interface NoticeAction {
  label: string;
  command: string;
  arg?: string;
}

/** Content-addressed out-of-line data (diff bodies, large outputs); fetched with `blob.get`. */
export interface BlobRef {
  /** Lowercase hex sha256 of the bytes. */
  id: string;
  bytes: number;
  mimeType?: string;
}

/** A renderable part of a message. */
export type Part = ContentBlock;

/** Tool content as the webview gets it: diff bodies stay out of line. */
export type ToolContentView =
  | { type: "content"; part: Part }
  | {
      type: "diff";
      changes: DiffChange[];
      /** The patch body, fetched on expand; absent for binary, symlink and directory changes. */
      patchRef?: BlobRef;
      stats: { add: number; del: number };
    }
  | { type: "terminal"; terminalId: string }
  | { type: "session"; sessionId: string }
  | { type: "unsupported"; originalType: string };

export interface PermissionOption {
  optionId: string;
  /** Plain text. */
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | (string & {});
}

/**
 * What a permission request is about (`v2/tool-calls`, permission requests).
 * Commands and paths are shown in full, with bidi and zero-width characters
 * revealed.
 */
export type PermissionSubject =
  | { type: "tool_call"; toolCallId: string; patch: Patch<ToolCallFields> }
  | { type: "command"; command: string; cwd: string; toolCallId?: string | null; terminalId?: string | null };

/** `cancelled` is also the answer for dismissal and policy decline. */
export type PermissionAnswer = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface ElicitationPropertySchema {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  oneOf?: { const: unknown; title?: string }[];
  format?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  /** Multi-select choices: plain `enum`, or titled `anyOf` / `oneOf` of `{ const, title }`. */
  items?: { type?: string; enum?: unknown[]; anyOf?: { const: unknown; title?: string }[]; oneOf?: { const: unknown; title?: string }[] };
}

/** Form schema (`v2/elicitation`); `pattern` is gone in v2. */
export interface ElicitationSchema {
  type: "object";
  title?: string | null;
  description?: string | null;
  properties: Record<string, ElicitationPropertySchema>;
  required?: string[] | null;
}

/** Unknown actions count as cancel (`v2/elicitation`). */
export type ElicitationAnswer =
  | { action: "accept"; content?: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

/** A file changed during a turn, after attribution (WP4). */
export interface ChangedFile {
  path: string;
  operation: DiffChange["operation"];
  oldPath?: string;
  add: number;
  del: number;
  binary?: boolean;
  /** `other`: changed during the turn but not attributable to this session; never reverted by default. */
  attribution: "session" | "other";
  state?: "pending" | "kept" | "reverted";
}

/** Fields every entry has. Entries are immutable snapshots: producers publish new objects, never mutate. */
interface EntryBase {
  key: EntryKey;
  /** Epoch ms of the first update; position in the transcript never changes after it. */
  ts: number;
  /** Set only when the entry came from a child (subagent) session. */
  sessionId?: string;
}

/** One transcript row. */
export type Entry = EntryBase &
  (
    | {
        kind: "user_message";
        messageId: string;
        parts: Part[];
        /** Client-side delivery of a prompt: `inserted` = the agent accepted it (`v2/prompt-lifecycle`). */
        delivery?: "queued" | "sending" | "inserted" | "failed";
        /** Why `delivery` is `failed`: `lost` means no answer came, so the agent may have it. */
        deliveryError?: { lost: boolean; message: string };
      }
    | { kind: "agent_message" | "agent_thought"; messageId: string; parts: Part[] }
    | {
        kind: "tool_call";
        toolCallId: string;
        name?: string;
        title: string;
        toolKind?: ToolKind;
        status: ToolStatus;
        locations?: Location[];
        content: ToolContentView[];
        rawInput?: unknown;
        rawOutput?: unknown;
        canCancel: boolean;
        /** Listed in the last reported `background`. */
        background?: boolean;
        /** The tool call's top-level `_meta`, as last patched. */
        meta?: Meta;
      }
    | { kind: "plan"; planId: string; body: PlanBody }
    | {
        kind: "permission";
        requestId: string;
        /** Prompt copy; it does not retitle the tool. */
        title: string;
        description?: string;
        subject?: PermissionSubject;
        options: PermissionOption[];
        toolCallId?: string;
        outcome?: PermissionAnswer;
      }
    | {
        kind: "elicitation";
        requestId: string;
        mode: "form" | "url";
        message: string;
        schema?: ElicitationSchema;
        url?: string;
        elicitationId?: string;
        outcome?: "accepted" | "declined" | "cancelled" | "completed";
      }
    /** One roster entry per child session, updated in place. */
    | {
        kind: "subagent";
        childSessionId: string;
        title?: string;
        description?: string;
        state: SessionState;
        stopReason?: StopReason;
        canCancel: boolean;
      }
    | { kind: "session_message"; messageId: string; from: string; to: string; parts: Part[] }
    | {
        kind: "notice";
        level: "info" | "warning" | "error";
        text: string;
        description?: string;
        /** A button that runs a Shipwreck command (with `arg`, such as the thread id). */
        action?: NoticeAction;
      }
    | { kind: "compaction"; compactionId: string; status: string; summary?: Part[]; error?: string }
    | { kind: "changes"; turnId: string; files: ChangedFile[] }
    /** Agent switch inside a thread, with the context handed to the new agent. */
    | { kind: "handoff"; toAgentId: string; fromAgents: string[]; included: number; omitted: number; text: string }
    /** Legacy 0.1.x timeline marker, kept so migrated threads render. */
    | { kind: "marker"; text: string; state?: string; summary?: string }
  );

export type EntryKind = Entry["kind"];

/** A prompt waiting in the local queue (`queue` slice); persisted with the thread. */
export interface QueueItem {
  itemId: string;
  text: string;
  attachments: Attachment[];
  createdAt: number;
  state: "queued" | "sending" | "failed";
  error?: string;
}
