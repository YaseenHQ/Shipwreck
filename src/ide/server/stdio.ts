/**
 * The stdio fallback for agents that cannot reach an HTTP MCP server: the
 * agent starts `dist/ideBridge.js` (plain Node through the editor's own
 * executable), which relays its stdin/stdout to this local socket.
 *
 * The bridge's first line is `<token>[ <session>]`; JSON-RPC lines follow.
 * No "vscode" import.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { McpServerSpec } from "../../protocol";
import { type McpDispatcher, IDE_SERVER_NAME, RPC } from "../protocol";

const MAX_PRE_AUTH_CHARS = 1024;
const MAX_LINE_CHARS = 10 * 1024 * 1024;
const BIND_ATTEMPTS = 5;

/**
 * Splits a byte stream into lines in time linear in its length: each chunk
 * is scanned once, and a partial line is kept as pieces until its newline
 * arrives. `\r\n` and `\n` both end a line.
 */
export class LineSplitter {
  private pieces: string[] = [];
  private pending = 0;

  constructor(private readonly maxChars: () => number) {}

  /** The complete lines in `chunk`, or "overflow" once a line grows past the limit. */
  push(chunk: string): string[] | "overflow" {
    const out: string[] = [];
    let start = 0;
    for (let nl = chunk.indexOf("\n"); nl >= 0; nl = chunk.indexOf("\n", start)) {
      const tail = chunk.slice(start, nl);
      if (this.pending + tail.length > this.maxChars()) return "overflow";
      const line = this.pieces.length ? this.pieces.join("") + tail : tail;
      this.pieces = [];
      this.pending = 0;
      out.push(line.endsWith("\r") ? line.slice(0, -1) : line);
      start = nl + 1;
    }
    if (start < chunk.length) {
      const rest = chunk.slice(start);
      this.pending += rest.length;
      if (this.pending > this.maxChars()) return "overflow";
      this.pieces.push(rest);
    }
    return out;
  }
}

export interface StdioServerOptions {
  /** Absolute path of the bundled bridge script. */
  bridgePath: string;
  /** Absolute path of a Node-compatible executable (the editor's, with ELECTRON_RUN_AS_NODE). */
  execPath?: string;
  token?: string;
  log?: (message: string) => void;
}

const pipeName = () => {
  const id = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\shipwreck-ide-${id}` : path.join(os.tmpdir(), `shipwreck-ide-${id}.sock`);
};

export class McpStdioServer {
  readonly token: string;
  private pipe = pipeName();
  private server?: net.Server;
  private bound?: Promise<string>;
  private readonly sockets = new Set<net.Socket>();
  private nextPeer = 0;

  constructor(
    private readonly dispatcher: McpDispatcher,
    private readonly o: StdioServerOptions,
  ) {
    this.token = o.token ?? crypto.randomBytes(24).toString("hex");
  }

  /** Listens on the local socket (idempotent); a taken name is retried under a new one. */
  start(): Promise<string> {
    this.bound ??= this.bind().catch((e: unknown) => {
      this.bound = undefined;
      throw e;
    });
    return this.bound;
  }

  /**
   * The `stdio` MCP server entry for a session. Starts listening if needed:
   * the agent spawns the bridge only after `session/new`, by which time the
   * socket is up.
   */
  spec(session: string): McpServerSpec {
    this.start().catch((e: unknown) => this.o.log?.(`IDE MCP socket failed: ${(e as Error).message}`));
    return {
      type: "stdio",
      name: IDE_SERVER_NAME,
      command: this.o.execPath ?? process.execPath,
      args: [this.o.bridgePath],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "ACP_IDE_PIPE", value: this.pipe },
        { name: "ACP_IDE_TOKEN", value: this.token },
        { name: "ACP_IDE_SESSION", value: encodeURIComponent(session) },
      ],
    };
  }

  private async bind(): Promise<string> {
    let last: unknown;
    for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt++) {
      if (attempt > 0) this.pipe = pipeName();
      const server = net.createServer((sock) => this.accept(sock));
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(this.pipe, () => {
            server.off("error", reject);
            resolve();
          });
        });
        if (process.platform !== "win32") fs.chmod(this.pipe, 0o600, () => undefined);
        server.unref();
        server.on("error", (e) => {
          this.o.log?.(`IDE MCP socket failed: ${e.message}`);
          if (this.server === server) {
            this.server = undefined;
            this.bound = undefined;
          }
        });
        this.server = server;
        return this.pipe;
      } catch (e) {
        last = e;
        this.o.log?.(`IDE MCP socket listen failed (${(e as Error).message}); rebinding`);
        server.close();
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  private accept(sock: net.Socket): void {
    this.sockets.add(sock);
    sock.unref();
    sock.setEncoding("utf8");
    const gone = new AbortController();
    let peer: { id: string; session: string; signal: AbortSignal } | undefined;
    const lines = new LineSplitter(() => (peer ? MAX_LINE_CHARS : MAX_PRE_AUTH_CHARS));
    sock.on("data", (chunk: string) => {
      const got = lines.push(chunk);
      if (got === "overflow") return void sock.destroy();
      for (const line of got) {
        if (!peer) {
          const [token, session = ""] = line.split(" ");
          if (token !== this.token) return void sock.destroy();
          peer = { id: `stdio:${this.nextPeer++}`, session: safeDecode(session), signal: gone.signal };
          continue;
        }
        if (line.trim()) void this.handle(sock, line, peer);
      }
    });
    sock.on("close", () => {
      gone.abort();
      this.sockets.delete(sock);
    });
    sock.on("error", () => sock.destroy());
  }

  private async handle(sock: net.Socket, line: string, peer: { id: string; session: string; signal: AbortSignal }): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.send(sock, { jsonrpc: "2.0", id: null, error: { code: RPC.parseError, message: "Parse error" } });
      return;
    }
    const out = await this.dispatcher.handle(msg, peer);
    if (out) this.send(sock, out);
  }

  private send(sock: net.Socket, msg: unknown): void {
    if (!sock.destroyed) sock.write(`${JSON.stringify(msg)}\n`);
  }

  dispose(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = undefined;
    this.bound = undefined;
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
