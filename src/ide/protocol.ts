/**
 * The IDE MCP server's protocol core: JSON-RPC dispatch for MCP, shared by
 * the HTTP and stdio transports. No "vscode" import, so it runs headless and
 * under fake timers.
 *
 * Revisions:
 * - 2026-07-28 is handshake-free: a client calls `server/discover` and puts
 *   the revision on every request in `_meta["io.modelcontextprotocol/protocolVersion"]`
 *   (or the `MCP-Protocol-Version` header on HTTP).
 * - 2025-11-25 back to 2024-11-05 negotiate once through `initialize`.
 */
import type { Clock, Disposable } from "../protocol";

export const IDE_SERVER_NAME = "vscode";

/** Newest first. */
export const MCP_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export type McpVersion = (typeof MCP_VERSIONS)[number];
/** The newest revision that negotiates through `initialize`. */
const LATEST_HANDSHAKE: McpVersion = "2025-11-25";
export const VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

/** Every tool call gets this long before the caller gets an error. */
export const DEFAULT_TOOL_BUDGET_MS = 10_000;

export const RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  requestCancelled: -32800,
} as const;

export type JsonRpcId = string | number;
export type JsonRpcError = { code: number; message: string; data?: unknown };
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId | null; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcError };

/** What a tool gets besides its arguments. */
export interface ToolContext {
  /** Aborts on `notifications/cancelled`, a closed connection or the time budget. */
  signal: AbortSignal;
  /** The session key the server was handed for (see `mcpServersFor`). */
  session: string;
}

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  /** Time budget; the default is DEFAULT_TOOL_BUDGET_MS. */
  budgetMs?(args: Record<string, unknown>): number;
  /** Returns the text result. Throw ToolError for a message the agent should read. */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** A tool failure reported to the agent as a tool result with `isError`. */
export class ToolError extends Error {}

export interface ServerInfo {
  name: string;
  version: string;
  instructions: string;
}

/** One client link: a socket on stdio, a session URL on HTTP. */
export interface Peer {
  /** Scopes request ids for `notifications/cancelled`. */
  id: string;
  session: string;
  /** Aborts every request of this peer (socket closed). */
  signal?: AbortSignal;
  /** `MCP-Protocol-Version` header, when the transport has one. */
  version?: string;
}

class Cancelled extends Error {}

/** A Clock on real timers that never keeps the process alive. */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(cb, ms) {
    const t = setTimeout(cb, ms);
    t.unref?.();
    return { dispose: () => clearTimeout(t) };
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isSupportedVersion(v: unknown): v is McpVersion {
  return typeof v === "string" && (MCP_VERSIONS as readonly string[]).includes(v);
}

const fail = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

/**
 * Dispatches MCP messages. `handle` returns the response for a request and
 * `undefined` for notifications, responses and cancelled requests.
 */
export class McpDispatcher {
  private readonly inflight = new Map<string, AbortController>();

  constructor(
    private readonly tools: () => readonly McpTool[],
    private readonly info: ServerInfo,
    private readonly clock: Clock = systemClock,
  ) {}

  async handle(raw: unknown, peer: Peer): Promise<JsonRpcResponse | undefined> {
    if (!isObject(raw) || raw.jsonrpc !== "2.0") return fail(null, RPC.invalidRequest, "Invalid Request");
    const id = raw.id;
    const hasId = typeof id === "string" || typeof id === "number";
    const method = raw.method;
    if (typeof method !== "string") return undefined; // a response to us; the server sends no requests
    const params = isObject(raw.params) ? raw.params : {};
    if (!hasId) {
      this.notify(method, params, peer);
      return undefined;
    }
    const meta = isObject(params._meta) ? params._meta : undefined;
    const asked = meta?.[VERSION_META_KEY] ?? peer.version;
    if (asked !== undefined && method !== "initialize" && !isSupportedVersion(asked)) {
      return fail(id, RPC.invalidParams, "Unsupported protocol version", { supported: MCP_VERSIONS, requested: asked });
    }
    try {
      const result = await this.request(method, params, id, peer);
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      if (e instanceof Cancelled) return undefined;
      const err = e as { code?: unknown; message?: unknown };
      return fail(id, typeof err.code === "number" ? err.code : RPC.internalError, String(err.message ?? e));
    }
  }

  private notify(method: string, params: Record<string, unknown>, peer: Peer): void {
    if (method !== "notifications/cancelled") return; // initialized, progress, roots: nothing to do
    const requestId = params.requestId;
    if (typeof requestId === "string" || typeof requestId === "number") {
      this.inflight.get(`${peer.id}\0${requestId}`)?.abort(new Cancelled());
    }
  }

  private capabilities() {
    return { tools: { listChanged: false } };
  }

  private async request(method: string, params: Record<string, unknown>, id: JsonRpcId, peer: Peer): Promise<unknown> {
    const serverInfo = { name: this.info.name, version: this.info.version };
    switch (method) {
      case "server/discover":
        return {
          supportedVersions: MCP_VERSIONS,
          capabilities: this.capabilities(),
          serverInfo,
          instructions: this.info.instructions,
        };
      case "initialize": {
        const asked = params.protocolVersion;
        return {
          protocolVersion: isSupportedVersion(asked) ? asked : LATEST_HANDSHAKE,
          capabilities: this.capabilities(),
          serverInfo,
          instructions: this.info.instructions,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: this.tools().map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        };
      case "tools/call":
        return this.call(params, id, peer);
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: RPC.methodNotFound });
    }
  }

  private async call(params: Record<string, unknown>, id: JsonRpcId, peer: Peer): Promise<unknown> {
    const name = String(params.name ?? "");
    const args = isObject(params.arguments) ? params.arguments : {};
    const tool = this.tools().find((t) => t.name === name);
    const result = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
    if (!tool) return result(`Unknown tool: ${name}`, true);

    const key = `${peer.id}\0${id}`;
    const ac = new AbortController();
    this.inflight.set(key, ac);
    const subs: Disposable[] = [];
    if (peer.signal) {
      if (peer.signal.aborted) ac.abort(new Cancelled());
      const onPeerGone = () => ac.abort(new Cancelled());
      peer.signal.addEventListener("abort", onPeerGone, { once: true });
      subs.push({ dispose: () => peer.signal?.removeEventListener("abort", onPeerGone) });
    }
    const budget = tool.budgetMs?.(args) ?? DEFAULT_TOOL_BUDGET_MS;
    const timedOut = new ToolError(
      `${name} did not finish within ${Math.round(budget / 1000)} s (the language server or provider may be busy or hung); try again or use another tool.`,
    );
    subs.push(this.clock.setTimeout(() => ac.abort(timedOut), budget));
    // Settles as soon as the signal aborts, even when the tool ignores it.
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(ac.signal.reason);
      if (ac.signal.aborted) onAbort();
      else ac.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const run = tool.run(args, { signal: ac.signal, session: peer.session });
      run.catch(() => undefined); // a late failure after the budget has nowhere to go
      return result(await Promise.race([run, aborted]));
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      return result(e instanceof Error ? e.message : String(e), true);
    } finally {
      for (const s of subs) s.dispose();
      this.inflight.delete(key);
    }
  }
}
