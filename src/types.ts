/**
 * Shared types between the extension host and the chat webview.
 * This file must not import "vscode" or "@agentclientprotocol/sdk" — it is
 * bundled into the webview and defines the wire protocol between the two.
 */

/** How an agent is launched. */
export type DistributionKind = "npx" | "uvx" | "binary" | "custom";

export interface AgentDescriptor {
  /** Stable identifier: registry id, or `custom:<name>` for user-configured agents. */
  id: string;
  name: string;
  description?: string;
  version?: string;
  /** Icon URL (registry CDN) or absolute file path. */
  icon?: string;
  /** Sanitized icon as a data URI (data:image/svg+xml;base64,…). */
  iconSvg?: string;
  /** Webview URI of the stored icon file; replaces iconSvg in the 0.2.0 view contract. */
  iconUri?: string;
  /** True when iconSvg only uses currentColor/none/absent colors — safe to mask. */
  iconMono?: boolean;
  source: "registry" | "custom";
  installed: boolean;
  installKind?: DistributionKind;
  /** Runtime the distribution needs, if any. */
  requires?: "node" | "uv" | null;
  /** An install started from the chat is still running. */
  installing?: boolean;
  installedVersion?: string;
  /** Installed, and the registry lists a newer version. */
  updateAvailable?: boolean;
  /** No usable distribution on this machine; the entry is greyed out. */
  unavailableReason?: string;
  licenseUrl?: string;
  /** The registry published a checksum and the download matched it. */
  verified?: boolean;
  /** An x86_64 build running under emulation. */
  emulated?: boolean;
}

export interface InstalledAgentRecord {
  id: string;
  name: string;
  version?: string;
  kind: DistributionKind;
  /** For binary installs: directory containing the extracted archive. */
  installDir?: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  installedAt: number;
  sha256?: string;
  verified?: boolean;
  platformKey?: string;
  emulated?: boolean;
  runner?: "node" | "exec" | "interpreter";
  /** Folders of replaced versions, deleted once this version has started. */
  retired?: string[];
  /** Token of the launch confirmation the user accepted. */
  launchAccepted?: string;
}

export interface CustomAgentConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Optional local SVG icon path. */
  icon?: string;
}

/* ---------- app threads (canonical; agent sessions are backing handles) ---------- */

export interface ThreadBacking {
  agentId: string;
  sessionId: string;
  coveredEntries: number;
  lastUsedAt: number;
}

export interface ThreadMeta {
  id: string;
  title: string;
  /** User-renamed; agent titles never overwrite it. */
  titleIsUser?: boolean;
  workspace?: string;
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
  archived?: boolean;
  agents: string[];
  backing: ThreadBacking[];
  source?: { kind: "acp-import"; agentId: string; sessionId: string };
  preview?: string;
}

/* ---------- session view model ---------- */

export interface ModeInfo {
  id: string;
  name: string;
  description?: string | null;
}

export interface ConfigOptionInfo {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  /** Flattened options for select. */
  options?: {
    value: string;
    name: string;
    description?: string | null;
    group?: string;
    groupId?: string;
  }[];
}

export interface AgentModel {
  value: string;
  name: string;
  description?: string | null;
  group?: string;
}

/** What the model picker knows about one installed agent's models. */
export interface AgentModels {
  agentId: string;
  /** probing keeps the last known models while a fresh list is fetched. */
  status: "ready" | "probing" | "auth_required" | "error";
  /** Config option that selects the model; absent when the agent offers no choice. */
  configId?: string;
  models: AgentModel[];
  currentValue?: string;
  /** Model picked for this agent in the picker; applied to its new sessions. */
  preferredValue?: string;
  message?: string;
  checkedAt: number;
}

export interface UsageInfo {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
}

export interface SessionMeta {
  sessionId: string;
  agentId: string;
  title?: string | null;
  cwd: string;
  modes?: { currentModeId: string; availableModes: ModeInfo[] } | null;
  configOptions?: ConfigOptionInfo[];
  availableCommands?: { name: string; description?: string | null; inputHint?: string | null }[];
  usage?: UsageInfo | null;
  busy: boolean;
  createdAt: number;
  restored?: boolean;
}

/* ---------- chat entries ---------- */

export type Part =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string; fileContext?: FileContext }
  | { type: "resource"; uri: string; text?: string; mimeType?: string; fileContext?: FileContext }
  | { type: "audio"; data: string; mimeType: string };

export interface ToolCallState {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed" | string;
  content?: ToolCallContentState[];
  locations?: { path: string; line?: number | null }[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export type ToolCallContentState =
  | { type: "content"; content: Part }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string; output?: string; truncated?: boolean; exitStatus?: { exitCode: number | null; signal: string | null } | null };

export interface TerminalSnapshot {
  terminalId: string;
  output: string;
  truncated: boolean;
  exitStatus: { exitCode: number | null; signal: string | null } | null;
  live: boolean;
}

export type ChatEntry =
  | { id: string; kind: "user"; ts: number; parts: Part[]; local?: boolean }
  | { id: string; kind: "agent"; ts: number; parts: Part[]; streaming?: boolean; agentId?: string }
  | { id: string; kind: "thought"; ts: number; parts: Part[]; streaming?: boolean }
  | { id: string; kind: "tool"; ts: number; tool: ToolCallState; agentId?: string }
  | { id: string; kind: "plan"; ts: number; planId?: string; entries: PlanItem[]; agentId?: string }
  | { id: string; kind: "notice"; ts: number; severity: string; title: string; description?: string | null }
  | { id: string; kind: "marker"; ts: number; text: string; state?: string; summary?: string }
  | {
      id: string;
      kind: "handoff";
      ts: number;
      toAgentId: string;
      fromAgents: string[];
      included: number;
      omitted: number;
      text: string;
    }
  | {
      id: string;
      kind: "permission";
      ts: number;
      requestKey: string;
      toolCall: ToolCallState;
      description?: string;
      command?: string;
      options: { optionId: string; name: string; kind: string }[];
      state: "pending" | "selected" | "cancelled";
      selectedOptionId?: string;
    }
  | {
      id: string;
      kind: "elicitation";
      ts: number;
      elicitationId?: string;
      message: string;
      mode: string;
      url?: string;
      schema?: ElicitationFormSchema;
      state: "pending" | "accepted" | "declined" | "cancelled";
    }
  /** Files the agent changed in one turn, appended when the turn ends. */
  | {
      id: string;
      kind: "changes";
      ts: number;
      files: ChangedFile[];
      /** Paths whose changes were undone from this card. */
      reverted?: string[];
    };

export interface ChangedFile {
  path: string;
  add: number;
  del: number;
  kept?: boolean;
  /** The file did not exist before the turn. */
  created?: boolean;
}

export interface PlanItem {
  content: string;
  priority?: "high" | "medium" | "low" | string;
  status?: "pending" | "in_progress" | "completed" | string;
}

export interface ElicitationFormSchema {
  title?: string | null;
  description?: string | null;
  required?: string[];
  properties?: Record<
    string,
    {
      type?: string;
      title?: string;
      description?: string;
      default?: unknown;
      enum?: unknown[];
      minimum?: number;
      maximum?: number;
      minLength?: number;
      maxLength?: number;
      items?: { type?: string; enum?: unknown[] };
    }
  >;
}

export type AttachmentKind = "file" | "folder" | "selection" | "terminal" | "diagnostic";

export interface FileContext {
  diagnostics: {
    error: number;
    warning: number;
    items: { line: number; severity: "error" | "warning"; code?: string; message: string }[];
  };
  git?: "M" | "A" | "U";
}

export interface EditorContext extends FileContext {
  uri: string;
  name: string;
  /** `omitted`: over the size cap, so only the range travels (as a resource link). */
  selection?: { range: { startLine: number; endLine: number }; text: string; omitted?: true };
}

interface AttachmentBase {
  uri: string;
  name: string;
  range?: { startLine: number; endLine: number };
  text?: string;
  mimeType?: string;
  fileContext?: FileContext;
  contextSource?: "active-editor";
}

export type Attachment = AttachmentBase & (
  | { kind?: AttachmentKind }
  | { kind: "image"; data: string; mimeType: string }
  | { kind: "text-file"; text: string; mimeType: string }
  | { kind: "rejected"; error: string }
);

export interface MentionResult {
  uri: string;
  name: string;
  path: string;
}

/** A thread whose agent is working (or finished) while another thread is on screen. */
export interface ThreadActivity {
  threadId: string;
  agentId: string;
  /** done/failed/needs_input stay until the user opens the thread. */
  state: "running" | "needs_input" | "done" | "failed";
  updatedAt: number;
}

/* ---------- view model ---------- */

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "auth_required" | "error";

export interface SessionSummary {
  sessionId: string;
  title?: string | null;
  cwd: string;
  updatedAt?: string | null;
}

export interface AuthMethodInfo {
  id: string;
  name: string;
  description?: string | null;
  type: "agent" | "terminal";
}

export interface WorkspaceInfo {
  folders: { name: string; path: string }[];
  branch?: string;
}

/* ---------- 0.2.0 contracts ---------- */

export type { DomainEvent, Entry, EntryKey, ProtocolVersion } from "./protocol/domain";
export type { HostMsg, HostState, SliceName, TxOp, ViewMsg } from "./protocol/view";
