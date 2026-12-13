/*
 * A scripted ACP agent behind a fake child process. The host under test
 * spawns it through `child_process.spawn` (mocked by the test file), talks
 * newline-delimited JSON-RPC to it, and the agent records every frame.
 *
 * Tests script the agent per method and assert on the wire log, which is
 * the agent-facing public boundary of the host.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/** Command path a custom agent named `name` is launched with. */
export const fakeCommand = (name: string): string => `/fake-agents/${name}`;

export interface WireFrame {
  dir: "in" | "out";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Throw from a handler to answer with a JSON-RPC error. */
export class AgentError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type Params = Record<string, unknown>;
type Handler = (params: Params, agent: FakeAgent) => unknown;

/** Defaults: a v1 agent with load/list/resume support and one sign-in method. */
const defaultHandlers = (): Map<string, Handler> =>
  new Map<string, Handler>([
    [
      "initialize",
      (_p, a) => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: "sign-in", name: "Sign in" }],
        agentInfo: { name: a.name, title: a.name, version: "0.0.1" },
      }),
    ],
    ["session/new", (_p, a) => ({ sessionId: `${a.name}-s${++a.sessionCount}` })],
    ["session/resume", () => ({})],
    ["session/load", () => ({})],
    ["session/list", () => ({ sessions: [] })],
    ["session/close", () => ({})],
    ["authenticate", () => ({})],
    ["session/prompt", () => ({ stopReason: "end_turn" })],
  ]);

/**
 * One scripted agent. It outlives its processes: the wire log and the
 * handlers are shared by every spawn of the same command.
 */
export class FakeAgent {
  readonly wire: WireFrame[] = [];
  spawns = 0;
  sessionCount = 0;
  private handlers = defaultHandlers();
  private proc: FakeProcess | undefined;
  private nextId = 1;
  private readonly waiting = new Map<number | string, (frame: WireFrame) => void>();

  constructor(readonly name: string) {}

  /** Replace the handler for one method. */
  on(method: string, handler: Handler): this {
    this.handlers.set(method, handler);
    return this;
  }

  /** Inbound requests and notifications for `method`, oldest first. */
  received(method: string): Params[] {
    return this.wire.filter((f) => f.dir === "in" && f.method === method).map((f) => f.params as Params);
  }

  get running(): boolean {
    return !!this.proc && !this.proc.exited;
  }

  /** The agent process exits on its own; resolves once the exit has been reported and the next task has run. */
  async crash(code = 1): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exited) return;
    const closed = new Promise((r) => proc.once("close", r));
    proc.exit(code);
    await closed;
    await new Promise((r) => setTimeout(r, 0));
  }

  /** `session/update` notification to the client. */
  update(sessionId: string, update: Params): void {
    this.write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  /** A notification to the client. */
  notify(method: string, params: Params): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** Stream an agent reply in chunks. */
  say(sessionId: string, ...chunks: string[]): void {
    for (const text of chunks) {
      this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
  }

  /** Request to the client; resolves with its result (or rejects with its error). */
  ask(method: string, params: Params): Promise<unknown> {
    const id = `agent-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, (f) => (f.error ? reject(new AgentError(f.error.code, f.error.message)) : resolve(f.result)));
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Spawned by the mocked child_process. */
  attach(proc: FakeProcess): void {
    this.spawns++;
    this.proc = proc;
    let buf = "";
    proc.stdin.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.receive(JSON.parse(line) as Record<string, unknown>);
      }
    });
  }

  private receive(msg: Record<string, unknown>): void {
    const frame: WireFrame = { dir: "in" };
    if (msg.id !== undefined) frame.id = msg.id as number | string;
    if (typeof msg.method === "string") frame.method = msg.method;
    if (msg.params !== undefined) frame.params = msg.params;
    if ("result" in msg) frame.result = msg.result;
    if (msg.error) frame.error = msg.error as WireFrame["error"];
    this.wire.push(frame);

    if (!frame.method) {
      // A response to one of our requests.
      const settle = frame.id !== undefined ? this.waiting.get(frame.id) : undefined;
      if (settle && frame.id !== undefined) {
        this.waiting.delete(frame.id);
        settle(frame);
      }
      return;
    }
    const handler = this.handlers.get(frame.method);
    if (frame.id === undefined) {
      if (handler) void Promise.resolve().then(() => handler((frame.params ?? {}) as Params, this));
      return;
    }
    const id = frame.id;
    void Promise.resolve()
      .then(() => {
        if (!handler) throw new AgentError(-32601, `Method not found: ${frame.method}`);
        return handler((frame.params ?? {}) as Params, this);
      })
      .then(
        (result) => this.write({ jsonrpc: "2.0", id, result: result ?? null }),
        (err: unknown) =>
          this.write({
            jsonrpc: "2.0",
            id,
            error:
              err instanceof AgentError
                ? { code: err.code, message: err.message }
                : { code: -32603, message: err instanceof Error ? err.message : String(err) },
          }),
      );
  }

  private write(msg: Record<string, unknown>): void {
    const proc = this.proc;
    if (!proc || proc.exited) return;
    const frame: WireFrame = { dir: "out" };
    if (msg.id !== undefined) frame.id = msg.id as number | string;
    if (typeof msg.method === "string") frame.method = msg.method;
    if (msg.params !== undefined) frame.params = msg.params;
    if ("result" in msg) frame.result = msg.result;
    if (msg.error) frame.error = msg.error as WireFrame["error"];
    this.wire.push(frame);
    proc.stdout.write(JSON.stringify(msg) + "\n");
  }
}

let pids = 40_000;

/** The parts of ChildProcess the ACP connection uses. */
export class FakeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = ++pids;
  exited = false;

  constructor() {
    super();
    // Like a well-behaved agent, it exits when its stdin closes (EOF is ACP's shutdown signal).
    this.stdin.on("finish", () => this.exit(0));
  }

  kill(signal: string = "SIGTERM"): boolean {
    this.exit(null, signal);
    return true;
  }

  exit(code: number | null, signal: string | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => {
      this.emit("exit", code, signal);
      this.emit("close", code, signal);
    });
  }
}

/** Fake agents by command, plus every spawn the host attempted. */
export class FakeAgents {
  readonly byName = new Map<string, FakeAgent>();
  readonly spawned: { command: string; args: string[] }[] = [];

  add(name: string): FakeAgent {
    const agent = new FakeAgent(name);
    this.byName.set(name, agent);
    return agent;
  }

  get(name: string): FakeAgent {
    const a = this.byName.get(name);
    if (!a) throw new Error(`no fake agent ${name}`);
    return a;
  }

  /** Drop-in for `child_process.spawn`. Unknown commands fail like a missing binary. */
  readonly spawn = (command: string, args: string[] = []): FakeProcess => {
    const proc = new FakeProcess();
    const base = command.replace(/\\/g, "/");
    if (/taskkill(\.exe)?$/i.test(base)) {
      proc.exit(0);
      return proc;
    }
    this.spawned.push({ command: base, args });
    const agent = [...this.byName.values()].find((a) => fakeCommand(a.name) === base);
    if (!agent) {
      queueMicrotask(() => proc.emit("error", Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" })));
      proc.exit(-2);
      return proc;
    }
    agent.attach(proc);
    // A real child emits "spawn" once the process is running.
    queueMicrotask(() => proc.emit("spawn"));
    return proc;
  };
}

/** Shared by the mocked child_process module and the harness. */
export const fakeAgents = { current: new FakeAgents() };
