/**
 * MCP Streamable HTTP for the IDE tools: one server per window on
 * 127.0.0.1:<random>, serving every session. Each session gets its own URL
 * (`/mcp/<session>`) so tool calls know which session made them, and every
 * request must carry the window's bearer token.
 *
 * Only POST is served: the server never starts requests of its own, so GET
 * (a server-to-client stream) and DELETE (session end) answer 405, as the
 * transport allows. No "vscode" import.
 */
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { McpServerSpec } from "../../protocol";
import { type JsonRpcResponse, type McpDispatcher, IDE_SERVER_NAME, RPC, isSupportedVersion } from "../protocol";

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const BIND_ATTEMPTS = 5;

export interface HttpServerOptions {
  token?: string;
  /** For tests: pick the port to try first (0 = any). */
  port?: number;
  log?: (message: string) => void;
}

export class McpHttpServer {
  readonly token: string;
  private server?: http.Server;
  private bound?: Promise<number>;
  private boundPort?: number;
  private readonly sockets = new Set<import("node:net").Socket>();

  constructor(
    private readonly dispatcher: McpDispatcher,
    private readonly o: HttpServerOptions = {},
  ) {
    this.token = o.token ?? crypto.randomBytes(24).toString("base64url");
  }

  /** The bound port, once `start` resolved. */
  get port(): number | undefined {
    return this.boundPort;
  }

  /**
   * Binds the server (idempotent). A failed `listen` is retried on a fresh
   * random port; a server that later fails is dropped and bound again on the
   * next call.
   */
  start(): Promise<number> {
    this.bound ??= this.bind().catch((e: unknown) => {
      this.bound = undefined;
      throw e;
    });
    return this.bound;
  }

  /** The `http` MCP server entry for a session, or undefined while unbound. */
  spec(session: string): McpServerSpec | undefined {
    if (this.boundPort === undefined) return undefined;
    return {
      type: "http",
      name: IDE_SERVER_NAME,
      url: `http://${HOST}:${this.boundPort}/mcp/${encodeURIComponent(session)}`,
      headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
    };
  }

  private async bind(): Promise<number> {
    let last: unknown;
    for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt++) {
      const server = http.createServer((req, res) => void this.serve(req, res));
      server.keepAliveTimeout = 30_000;
      server.on("connection", (s) => {
        this.sockets.add(s);
        s.on("close", () => this.sockets.delete(s));
      });
      try {
        const port = await new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(attempt === 0 ? (this.o.port ?? 0) : 0, HOST, () => {
            server.off("error", reject);
            resolve((server.address() as import("node:net").AddressInfo).port);
          });
        });
        server.unref();
        server.on("error", (e) => {
          this.o.log?.(`IDE MCP HTTP server failed: ${e.message}`);
          if (this.server === server) this.drop();
        });
        this.server = server;
        this.boundPort = port;
        return port;
      } catch (e) {
        last = e;
        this.o.log?.(`IDE MCP HTTP listen failed (${(e as Error).message}); rebinding`);
        server.close();
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  private drop(): void {
    this.server?.close();
    this.server = undefined;
    this.boundPort = undefined;
    this.bound = undefined;
  }

  private authorized(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) return false;
    const given = Buffer.from(m[1].trim());
    const want = Buffer.from(this.token);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      if (res.headersSent) return;
      const text = body === undefined ? "" : JSON.stringify(body);
      res.writeHead(status, {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        "Cache-Control": "no-store",
        ...headers,
      });
      res.end(text);
    };
    try {
      const url = new URL(req.url ?? "/", `http://${HOST}`);
      const m = /^\/mcp(?:\/([^/]*))?\/?$/.exec(url.pathname);
      // Browsers send Origin; agents do not. Refusing foreign origins and hosts blocks DNS rebinding and drive-by pages.
      if (!this.localHost(req.headers.host) || !this.localOrigin(req.headers.origin)) return reply(403);
      if (!m) return reply(404);
      if (!this.authorized(req)) return reply(401, undefined, { "WWW-Authenticate": "Bearer" });
      if (req.method !== "POST") return reply(405, undefined, { Allow: "POST" });
      const version = req.headers["mcp-protocol-version"];
      if (typeof version === "string" && !isSupportedVersion(version)) {
        return reply(400, { jsonrpc: "2.0", id: null, error: { code: RPC.invalidRequest, message: `Unsupported MCP-Protocol-Version: ${version}` } });
      }
      const session = decodeURIComponent(m[1] ?? "");

      const body = await this.readBody(req);
      if (body === undefined) return reply(413);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return reply(400, { jsonrpc: "2.0", id: null, error: { code: RPC.parseError, message: "Parse error" } });
      }

      // A client that goes away cancels what it asked for.
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) gone.abort();
      });
      const peer = { id: `http:${session}`, session, signal: gone.signal, version: typeof version === "string" ? version : undefined };
      const one = async (msg: unknown): Promise<JsonRpcResponse | undefined> => {
        const out = await this.dispatcher.handle(msg, peer);
        // HTTP needs an answer for every request, even a cancelled one.
        const id = (msg as { id?: unknown } | null)?.id;
        const isRequest = typeof (msg as { method?: unknown } | null)?.method === "string" && (typeof id === "string" || typeof id === "number");
        if (!out && isRequest) return { jsonrpc: "2.0", id, error: { code: RPC.requestCancelled, message: "Request cancelled" } };
        return out;
      };
      if (Array.isArray(parsed)) {
        const out = (await Promise.all(parsed.map(one))).filter((r) => r !== undefined);
        return out.length ? reply(200, out) : reply(202);
      }
      const out = await one(parsed);
      return out ? reply(200, out) : reply(202);
    } catch (e) {
      this.o.log?.(`IDE MCP HTTP request failed: ${(e as Error).message}`);
      reply(500);
    }
  }

  private localHost(host: string | undefined): boolean {
    if (!host) return false;
    const name = host.replace(/:\d+$/, "").toLowerCase();
    return name === HOST || name === "localhost" || name === "[::1]";
  }

  private localOrigin(origin: string | undefined): boolean {
    if (origin === undefined) return true;
    try {
      return this.localHost(new URL(origin).host);
    } catch {
      return false;
    }
  }

  private readBody(req: http.IncomingMessage): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          resolve(undefined);
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  dispose(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.drop();
  }
}
