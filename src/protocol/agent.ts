/**
 * The agent client contract: implemented by the ACP layer (WP1), consumed by
 * the session engine (WP2) and the host (WP7). One AgentClient is one running
 * agent process speaking one negotiated protocol version.
 *
 * Types only; no "vscode" import (lint-enforced).
 */

import type {
  ConfigOption,
  ContentBlock,
  Disposable,
  DomainEvent,
  ElicitationAnswer,
  ElicitationSchema,
  PermissionAnswer,
  PermissionOption,
  PermissionSubject,
  ProtocolVersion,
  SessionState,
  SlashCommand,
} from "./domain";

/**
 * What the agent supports, normalized across v1 and v2
 * (`v2/initialization`: support markers are objects; omitted or null means
 * unsupported). Methods that are baseline in v2 (list, resume, close) are
 * always true on v2.
 */
export interface AgentCaps {
  image: boolean;
  audio: boolean;
  embeddedContext: boolean;
  /** stdio MCP servers may be sent (`session.mcp.stdio`); v1 always supports stdio. */
  mcpStdio: boolean;
  /** http MCP servers may be sent (`session.mcp.http`). */
  mcpHttp: boolean;
  /** `additionalDirectories` may be sent; never send it otherwise. */
  additionalDirectories: boolean;
  /** `session/delete`. */
  delete: boolean;
  /** `session/set_title`. */
  title: boolean;
  /** `auth/status`. */
  authStatus: boolean;
  /** `session/list`. */
  list: boolean;
  /** Reattach to a session: v2 `session/resume`; v1 `session/load` or resume. */
  resume: boolean;
  /**
   * A prompt sent during a turn steers it instead of waiting (O3): always on
   * v2; on v1 only when `initialize._meta.steering.supported` is set.
   */
  steering?: boolean;
}

/**
 * How to authenticate (`v2/authentication`). The client MUST NOT call
 * login or logout when the list is empty.
 */
export interface AuthMethod {
  methodId: string;
  /** Plain text. */
  name: string;
  description?: string | null;
  type: "agent" | "terminal";
  /** Terminal methods: arguments and environment for the login command. */
  args?: string[];
  env?: { name: string; value: string }[];
}

/** `auth/status`; an unknown state counts as `unknown`. */
export interface AuthStatus {
  state: "authenticated" | "unauthenticated" | "not_required" | "unknown";
  accounts?: { label: string; description?: string | null; active?: boolean | null }[];
}

/**
 * MCP server given to a session (`v2/session-setup`). Every server has a
 * type; SSE is not supported. A stdio `command` MUST be absolute, or
 * `session/new` fails with -32602. Names are unique per session.
 */
export type McpServerSpec =
  | { type: "stdio"; name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };

/** Result of creating or resuming a session. Lists here replace what the client held (`v2/session-setup`). */
export interface SessionSetup {
  sessionId: string;
  configOptions: ConfigOption[];
  commands: SlashCommand[];
  state: SessionState;
  /** A replaying resume ended with neither `replay_complete` nor a success response. */
  replayTruncated?: boolean;
}

/** One entry of `session/list`. */
export interface SessionSummary {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  title?: string | null;
  updatedAt?: string | null;
}

/**
 * How to start an agent. `command` is always absolute (WP6 resolves it);
 * `agentId`/`version`, when present, key the profile cache (`agentId@version`).
 * Structurally compatible with the legacy installer LaunchSpec.
 */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  description?: string;
  agentId?: string;
  version?: string;
}

/** A permission request from the agent (`session/request_permission`). */
export interface PermissionAsk {
  sessionId: string;
  /** Unique per client; used as the entry id. */
  requestId: string;
  /** Prompt copy, plain text; it does not retitle the tool. */
  title: string;
  description?: string | null;
  subject?: PermissionSubject;
  /** At least one option. */
  options: PermissionOption[];
}

/** An elicitation (`elicitation/create`), only for modes the client advertised. */
export type ElicitationAsk = {
  /** Unique per client; used as the entry id. */
  requestId: string;
  sessionId?: string;
  toolCallId?: string | null;
  /** Plain text. The UI names the requesting agent. */
  message: string;
} & (
  | { mode: "form"; schema: ElicitationSchema }
  /** URL mode needs explicit user consent before opening. */
  | { mode: "url"; elicitationId: string; url: string }
);

/**
 * Implemented by the engine. `signal` aborts on `$/cancel_request` or when
 * the session closes; the engine then dismisses the card and answers
 * `cancelled` (`v2/cancellation`).
 */
export interface ClientHandlers {
  requestPermission(req: PermissionAsk, signal: AbortSignal): Promise<PermissionAnswer>;
  elicit(req: ElicitationAsk, signal: AbortSignal): Promise<ElicitationAnswer>;
  /**
   * v1 only: the agent is about to write `path` through the client's
   * `fs/write_text_file`. Resolves once the before-image is recorded
   * (forwarded to `ChangeTrackerPort.beforeWrite`).
   */
  beforeWrite?(sessionId: string, path: string): Promise<void>;
}

/** Why the agent process went away. */
export interface AgentExit {
  code: number | null;
  signal: string | null;
  /** True when `shutdown()` asked for it. */
  requested: boolean;
  /** Last stderr lines, for the error surface. */
  stderrTail?: string;
}

/** `shipwreck.trace`: `messages` logs method and direction with prompt content redacted; `verbose` logs whole frames. */
export type TraceLevel = "off" | "messages" | "verbose";

/** One JSON-RPC frame for the ACP traffic log (`shipwreck.trace`). */
export interface TraceFrame {
  ts: number;
  dir: "in" | "out";
  kind: "request" | "response" | "error" | "notification";
  method?: string;
  id?: string | number;
  /** Present only at `verbose`; prompt content is redacted at `messages`. */
  body?: unknown;
  /** The session the frame belongs to, when it names one (O5). */
  session?: string;
  /** `mcp` for IDE MCP traffic; ACP otherwise (O5). */
  protocol?: "acp" | "mcp";
}

/** v1 `fs/*` served by the client (buffer-aware reads and writes). */
export interface ClientFsPort {
  /** 1-based `line`; `limit` lines. */
  read(path: string, line?: number | null, limit?: number | null): Promise<string>;
  write(path: string, content: string): Promise<void>;
}

export interface AgentClient {
  readonly protocol: ProtocolVersion;
  readonly agentInfo: { name: string; version?: string; title?: string };
  readonly caps: AgentCaps;
  readonly authMethods: AuthMethod[];

  /** Every DomainEvent, for every session of this agent, in wire order per session. */
  onEvent(cb: (e: DomainEvent) => void): Disposable;
  /** `auth/status_update`. */
  onAuthStatus(cb: (s: AuthStatus) => void): Disposable;
  /** The process exited or the stream closed. Restart policy belongs to the engine and host. */
  onExit(cb: (e: AgentExit) => void): Disposable;
  /** Traffic frames; emitted only while the trace level is not `off`. */
  onTrace(cb: (f: TraceFrame) => void): Disposable;
  /** Applies live; starts `off`. */
  setTrace(level: TraceLevel): void;
  /** Any inbound frame; the pool's stall guard reads it. */
  onTraffic?(cb: () => void): Disposable;
  /** v1 client terminals still running; they keep the agent busy. */
  onTerminalsRunning?(cb: (running: number) => void): Disposable;

  newSession(p: { cwd: string; additionalDirectories?: string[]; mcpServers: McpServerSpec[] }): Promise<SessionSetup>;
  /**
   * Reattach. With `replay`, history is replayed as events before the
   * response; never start a second replaying resume while one is pending.
   */
  resume(p: {
    sessionId: string;
    cwd: string;
    additionalDirectories?: string[];
    mcpServers: McpServerSpec[];
    replay: boolean;
  }): Promise<SessionSetup>;
  /** Pages until `nextCursor` is null or omitted; `""` is a valid cursor (`v2/session-list`). */
  list(p: { cwd?: string }): AsyncIterable<SessionSummary>;
  /** Also stops background work. -32002 (unknown session) counts as success. */
  close(sessionId: string): Promise<void>;
  /** Only when `caps.delete`. -32002 counts as success. */
  delete?(sessionId: string): Promise<void>;
  /** Only when `caps.title`. */
  setTitle?(sessionId: string, title: string): Promise<void>;

  /**
   * Resolves when the prompt is inserted, not when the turn is done
   * (`v2/prompt-lifecycle`); progress arrives as `state` events. An error
   * means the prompt was not inserted. `idempotencyKey` is one UUID per
   * submission, reused on retry and never for a different prompt. On v1
   * the messageId is client-generated and resolves once the request is
   * written.
   */
  prompt(
    sessionId: string,
    blocks: ContentBlock[],
    o: { idempotencyKey: string; signal?: AbortSignal },
  ): Promise<{ messageId: string }>;
  /** `session/cancel`; the session ends with an idle `cancelled` state. */
  cancel(sessionId: string): void;
  /** Only while the tool call advertised cancel (`canCancel`). */
  cancelTool?(sessionId: string, toolCallId: string): Promise<void>;
  /** Only while the terminal advertised cancel. */
  cancelTerminal?(sessionId: string, terminalId: string): Promise<void>;
  /** Returns the full option list, which replaces the held one. */
  setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<ConfigOption[]>;

  login(methodId: string): Promise<void>;
  logout?(): Promise<void>;
  /** Only when `caps.authStatus`. */
  authStatus?(): Promise<AuthStatus>;

  /** close sessions, end stdin, wait `graceMs`, TERM, then KILL (`v2/transports`, shutdown). */
  shutdown(o?: { graceMs?: number }): Promise<void>;
}

export interface AgentLauncher {
  /**
   * Spawn once and negotiate: v2 first, v1 only when the agent offers
   * nothing else, on the same stream. Auth errors, crashes and
   * timeouts are surfaced, never masked by a fallback.
   */
  launch(
    spec: LaunchSpec,
    cwd: string,
    h: ClientHandlers,
    o?: { initTimeoutMs?: number; startTimeoutMs?: number },
  ): Promise<AgentClient>;
}
