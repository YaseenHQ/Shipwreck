/**
 * Wire shapes (v1 and v2) to the protocol-neutral domain model and back.
 * Unknown variants never throw: blocks become `unsupported`, everything else
 * is dropped, as `v2/extensibility` requires.
 */
import type {
  AuthMethod,
  AuthStatus,
  ConfigOption,
  ConfigSelectOption,
  ContentBlock,
  DiffChange,
  Location,
  McpServerSpec,
  PermissionOption,
  PlanItem,
  SlashCommand,
  ToolContent,
  ToolStatus,
} from "../protocol";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const optStr = (v: unknown): string | null | undefined => (v === null ? null : str(v));

/* ---------------- content ---------------- */

export function contentIn(raw: unknown): ContentBlock {
  const b = isObj(raw) ? raw : {};
  switch (b.type) {
    case "text":
      return { type: "text", text: str(b.text) ?? "" };
    case "image":
      return { type: "image", data: str(b.data) ?? "", mimeType: str(b.mimeType) ?? "", uri: optStr(b.uri) };
    case "audio":
      return { type: "audio", data: str(b.data) ?? "", mimeType: str(b.mimeType) ?? "" };
    case "resource_link":
      return {
        type: "resource_link",
        uri: str(b.uri) ?? "",
        name: str(b.name) ?? "",
        title: optStr(b.title),
        description: optStr(b.description),
        mimeType: optStr(b.mimeType),
        size: typeof b.size === "number" ? b.size : null,
      };
    case "resource": {
      const r = isObj(b.resource) ? b.resource : {};
      const out: ContentBlock = { type: "resource", uri: str(r.uri) ?? "", mimeType: optStr(r.mimeType) };
      if (typeof r.text === "string") out.text = r.text;
      if (typeof r.blob === "string") out.blob = r.blob;
      return out;
    }
    default:
      return { type: "unsupported", originalType: str(b.type) ?? "unknown" };
  }
}

export const contentListIn = (raw: unknown): ContentBlock[] => (Array.isArray(raw) ? raw.map(contentIn) : []);

/** Domain blocks to wire blocks (the same for v1 and v2); placeholders are not sent. */
export function contentOut(blocks: readonly ContentBlock[]): Obj[] {
  const out: Obj[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "text":
        out.push({ type: "text", text: b.text });
        break;
      case "image":
        out.push({ type: "image", data: b.data, mimeType: b.mimeType, ...(b.uri ? { uri: b.uri } : {}) });
        break;
      case "audio":
        out.push({ type: "audio", data: b.data, mimeType: b.mimeType });
        break;
      case "resource_link":
        out.push(dropNullish({ type: "resource_link", uri: b.uri, name: b.name, title: b.title, description: b.description, mimeType: b.mimeType, size: b.size }));
        break;
      case "resource":
        out.push({
          type: "resource",
          resource: dropNullish(b.blob !== undefined ? { uri: b.uri, mimeType: b.mimeType, blob: b.blob } : { uri: b.uri, mimeType: b.mimeType, text: b.text ?? "" }),
        });
        break;
      case "unsupported":
        break;
    }
  }
  return out;
}

function dropNullish(o: Obj): Obj {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
}

/* ---------------- tool calls ---------------- */

const STATUSES = new Set<ToolStatus>(["pending", "in_progress", "completed", "failed", "cancelled", "paused"]);

/** Unknown statuses count as `in_progress` (`v2/tool-calls`). */
export function statusIn(raw: unknown): ToolStatus {
  return STATUSES.has(raw as ToolStatus) ? (raw as ToolStatus) : "in_progress";
}

/** Line 0 is invalid and is dropped (`v2/tool-calls`). */
export function locationsIn(raw: unknown): Location[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObj).map((l) => {
    const loc: Location = { path: str(l.path) ?? "" };
    if (typeof l.line === "number" && l.line >= 1) loc.line = l.line;
    return loc;
  });
}

const OPERATIONS = new Set<DiffChange["operation"]>(["add", "delete", "modify", "move", "copy"]);

export function toolContentIn(raw: unknown): ToolContent {
  const c = isObj(raw) ? raw : {};
  switch (c.type) {
    case "content":
      return { type: "content", content: contentIn(c.content) };
    case "diff": {
      if (Array.isArray(c.changes)) {
        // v2: structured diff, passed through whole (no per-hunk split).
        const changes: DiffChange[] = c.changes.filter(isObj).flatMap((ch) => {
          const op = ch.operation as DiffChange["operation"];
          if (!OPERATIONS.has(op)) return [];
          const d: DiffChange = { operation: op, path: str(ch.path) ?? "" };
          if (typeof ch.oldPath === "string") d.oldPath = ch.oldPath;
          if (typeof ch.fileType === "string") d.fileType = ch.fileType;
          if (typeof ch.mimeType === "string") d.mimeType = ch.mimeType;
          return [d];
        });
        const p = isObj(c.patch) && c.patch.format === "git_patch" && typeof c.patch.text === "string" ? c.patch.text : undefined;
        return { type: "diff", changes, patch: p !== undefined ? { format: "git_patch", text: p } : null };
      }
      // v1: one file's full text before and after.
      const path = str(c.path) ?? "";
      const oldText = typeof c.oldText === "string" ? c.oldText : null;
      return {
        type: "diff",
        changes: [{ operation: oldText === null ? "add" : "modify", path }],
        patch: null,
        v1Text: { path, oldText, newText: str(c.newText) ?? "" },
      };
    }
    case "terminal":
      return { type: "terminal", terminalId: str(c.terminalId) ?? "" };
    case "session":
      return { type: "session", sessionId: str(c.sessionId) ?? "" };
    default:
      return { type: "unsupported", originalType: str(c.type) ?? "unknown" };
  }
}

/* ---------------- plans ---------------- */

export function planItemsIn(raw: unknown): PlanItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObj).map((e) => ({
    content: str(e.content) ?? "",
    priority: str(e.priority) ?? "medium",
    status: str(e.status) ?? "pending",
  }));
}

/* ---------------- config options and commands ---------------- */

function selectOptionsIn(raw: unknown): Extract<ConfigOption, { type: "select" }>["options"] {
  if (!Array.isArray(raw)) return [];
  const items = raw.filter(isObj);
  const one = (o: Obj): ConfigSelectOption => ({ value: str(o.value) ?? "", name: str(o.name) ?? "", description: optStr(o.description) });
  if (items.some((o) => Array.isArray(o.options))) {
    return items.map((g) => ({
      groupId: str(g.groupId) ?? str(g.group) ?? "",
      name: str(g.name) ?? "",
      options: (Array.isArray(g.options) ? g.options.filter(isObj) : []).map(one),
    }));
  }
  return items.map(one);
}

/** v2 uses `configId`/`groupId`, v1 `id`/`group`; unknown option types are dropped. */
export function configOptionsIn(raw: unknown): ConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ConfigOption[] = [];
  for (const o of raw.filter(isObj)) {
    const base = {
      configId: str(o.configId) ?? str(o.id) ?? "",
      name: str(o.name) ?? "",
      description: optStr(o.description),
      category: optStr(o.category),
    };
    if (o.type === "select") out.push({ ...base, type: "select", currentValue: str(o.currentValue) ?? "", options: selectOptionsIn(o.options) });
    else if (o.type === "boolean") out.push({ ...base, type: "boolean", currentValue: o.currentValue === true });
  }
  return out;
}

/** v2 keeps only `type: "command"` (`v2/slash-commands`); v1 commands carry no type. */
export function commandsIn(raw: unknown, version: 1 | 2): SlashCommand[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isObj)
    .filter((c) => (version === 2 ? c.type === "command" : c.type === undefined || c.type === "command"))
    .map((c) => {
      const input = isObj(c.input) ? c.input : undefined;
      const hint = input && (version === 1 || input.type === "text") ? str(input.hint) : undefined;
      return { name: str(c.name) ?? "", description: str(c.description) ?? "", inputHint: hint ?? null };
    });
}

/* ---------------- permissions ---------------- */

export function permissionOptionsIn(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObj).map((o) => ({ optionId: str(o.optionId) ?? "", name: str(o.name) ?? "", kind: str(o.kind) ?? "allow_once" }));
}

/* ---------------- auth ---------------- */

export function authMethodsIn(raw: unknown): AuthMethod[] {
  if (!Array.isArray(raw)) return [];
  const out: AuthMethod[] = [];
  for (const m of raw.filter(isObj)) {
    const methodId = str(m.methodId) ?? str(m.id);
    if (!methodId) continue;
    // v1 agent methods carry no type; unknown v2 types are not offered.
    const type = m.type === undefined || m.type === "agent" ? "agent" : m.type === "terminal" ? "terminal" : undefined;
    if (!type) continue;
    const method: AuthMethod = { methodId, name: str(m.name) ?? methodId, description: optStr(m.description), type };
    if (Array.isArray(m.args)) method.args = m.args.filter((a): a is string => typeof a === "string");
    if (Array.isArray(m.env)) {
      method.env = m.env.filter(isObj).map((e) => ({ name: str(e.name) ?? "", value: str(e.value) ?? "" }));
    } else if (isObj(m.env)) {
      method.env = Object.entries(m.env).map(([name, value]) => ({ name, value: String(value) }));
    }
    out.push(method);
  }
  return out;
}

const AUTH_STATES = new Set(["authenticated", "unauthenticated", "not_required", "unknown"]);

/** Unknown states count as `unknown`; account names, emails and organizations are not kept. */
export function authStatusIn(raw: unknown): AuthStatus {
  const r = isObj(raw) ? raw : {};
  const state = AUTH_STATES.has(r.state as string) ? (r.state as AuthStatus["state"]) : "unknown";
  const status: AuthStatus = { state };
  if (Array.isArray(r.accounts)) {
    status.accounts = r.accounts.filter(isObj).map((a) => ({
      label: str(a.label) ?? "",
      description: optStr(a.description),
      active: typeof a.active === "boolean" ? a.active : null,
    }));
  }
  return status;
}

/* ---------------- MCP servers ---------------- */

const isAbsolute = (p: string) => /^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(p);

/**
 * MCP servers for a session. A stdio command must be absolute on v2 (the
 * agent fails `session/new` otherwise), so a relative one is an error here,
 * before anything is sent. Transports the agent did not advertise are left
 * out; names must be unique.
 */
export function mcpServersOut(
  servers: readonly McpServerSpec[],
  version: 1 | 2,
  caps: { stdio: boolean; http: boolean },
): { servers: Obj[]; dropped: string[] } {
  const seen = new Set<string>();
  const out: Obj[] = [];
  const dropped: string[] = [];
  for (const s of servers) {
    if (seen.has(s.name)) throw new Error(`Duplicate MCP server name "${s.name}"`);
    seen.add(s.name);
    if (s.type === "stdio") {
      if (!caps.stdio) {
        dropped.push(s.name);
        continue;
      }
      if (version === 2 && !isAbsolute(s.command)) {
        throw new Error(`MCP server "${s.name}": the command must be an absolute path, got "${s.command}"`);
      }
      const base = { name: s.name, command: s.command, args: s.args, env: s.env };
      out.push(version === 2 ? { type: "stdio", ...base } : base);
    } else {
      if (!caps.http) {
        dropped.push(s.name);
        continue;
      }
      out.push({ type: "http", name: s.name, url: s.url, headers: s.headers });
    }
  }
  return { servers: out, dropped };
}

/* ---------------- errors ---------------- */

/** JSON-RPC error fields of anything thrown by the SDK, with `data` kept verbatim. */
export function errorOf(e: unknown): { code?: number; message: string; data?: unknown } {
  if (isObj(e)) {
    const out: { code?: number; message: string; data?: unknown } = { message: str(e.message) ?? String(e) };
    if (typeof e.code === "number") out.code = e.code;
    if ("data" in e && e.data !== undefined) out.data = e.data;
    return out;
  }
  return { message: String(e) };
}

export const SESSION_NOT_FOUND = -32002;
export const AUTH_REQUIRED = -32000;
