/**
 * AgentClient over ACP v1 (the SDK's stable default import), upgraded to the
 * v2-shaped domain model by v1/upgrade.ts.
 *
 * v1 differs where the domain model does not: the prompt RPC lasts the whole
 * turn, so `state` events are synthesized around it; the client serves
 * `fs/*` (buffer-aware, through the host's port) and `terminal/*`
 * (clientTerminals.ts); modes are a config option.
 */
import { randomUUID } from "crypto";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentCaps,
  AgentClient,
  AuthMethod,
  AuthStatus,
  ClientHandlers,
  ConfigOption,
  ContentBlock,
  ElicitationAsk,
  McpServerSpec,
  PermissionAnswer,
  PermissionAsk,
  SessionSetup,
  SessionSummary,
} from "../../protocol";
import { BaseClient, type Wiring } from "../clientBase";
import {
  AUTH_REQUIRED,
  authMethodsIn,
  authStatusIn,
  contentOut,
  errorOf,
  mcpServersOut,
  permissionOptionsIn,
  SESSION_NOT_FOUND,
} from "../convert";
import { ReportedTools, subjectTool } from "../askTools";
import { ClientTerminals } from "../terminals/clientTerminals";
import { toolPatchIn } from "../v2/events";
import { V1_MODE_CONFIG_ID, V1Upgrader } from "./upgrade";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const codeOf = (e: unknown) => (isObj(e) && typeof e.code === "number" ? e.code : undefined);

/** The client side of v1 `fs/*`: reads see unsaved editor buffers, writes land on the undo stack. */
export interface ClientFs {
  readTextFile(path: string, line?: number | null, limit?: number | null): Promise<string>;
  writeTextFile(path: string, content: string): Promise<void>;
}

/** v1 steering extension (`initialize._meta.steering.supported`). */
export const STEERING_METHOD = "_session/steering";

let clients = 0;

export interface V1ClientOptions {
  clientInfo: { name: string; title?: string; version: string };
  fs?: ClientFs;
  launcher?: string | null;
  /** `terminal/wait_for_exit` limit; 0 waits forever. */
  terminalWaitTimeoutMs?: number;
  /** The initialize result the probe already received; the SDK client then skips initialize. */
  initialized?: unknown;
  signal?: AbortSignal;
}

/** v1 client capabilities: hybrid probes carry the same set. */
export function v1ClientCapabilities(fs: boolean): Obj {
  return {
    ...(fs ? { fs: { readTextFile: true, writeTextFile: true } } : {}),
    terminal: true,
    auth: { terminal: true },
    elicitation: { form: {}, url: {} },
    session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
    subagents: {},
    plan: {},
  };
}

export class V1Client extends BaseClient implements AgentClient {
  readonly protocol = 1 as const;
  agentInfo: { name: string; version?: string; title?: string } = { name: "agent" };
  caps!: AgentCaps;
  authMethods: AuthMethod[] = [];
  /** `initialize._meta.steering.supported`: prompts may be sent during a turn. */
  steering = false;

  private conn!: acp.ClientConnection;
  private readonly upgrader = new V1Upgrader();
  private readonly reported = new ReportedTools();
  private readonly prefix = `v1c${++clients}-`;
  private asks = 0;
  private hasResume = false;
  private hasLoad = false;
  private hasClose = false;
  private readonly cwds = new Map<string, string>();
  /** Sessions with a prompt RPC in flight. */
  private readonly busy = new Set<string>();
  private authState: AuthStatus["state"] | undefined;
  logout?: () => Promise<void>;
  authStatus?: () => Promise<AuthStatus>;
  delete?: (sessionId: string) => Promise<void>;
  setTitle?: (sessionId: string, title: string) => Promise<void>;

  private constructor(
    w: Wiring,
    private readonly h: ClientHandlers,
    private readonly o: V1ClientOptions,
  ) {
    super(w);
    this.terminals = new ClientTerminals({
      emit: (e) => this.emit(e),
      onRunningChange: (n) => this.terminalEvents.fire(n),
      launcher: o.launcher,
      waitTimeoutMs: o.terminalWaitTimeoutMs,
    });
  }

  static async connect(w: Wiring, h: ClientHandlers, o: V1ClientOptions): Promise<V1Client> {
    const c = new V1Client(w, h, o);
    c.conn = c.app().connect(w.channel.view());
    try {
      const init =
        o.initialized ??
        (await c.conn.agent.request(
          acp.methods.agent.initialize,
          { protocolVersion: 1, clientInfo: o.clientInfo, clientCapabilities: v1ClientCapabilities(!!o.fs) as acp.ClientCapabilities },
          o.signal ? { cancellationSignal: o.signal, stopWaitingOnCancel: true } : undefined,
        ));
      if (!isObj(init) || init.protocolVersion !== 1) throw new Error(`The agent selected ACP version ${String(isObj(init) ? init.protocolVersion : init)}`);
      c.setup(init);
    } catch (e) {
      c.conn.close();
      throw e;
    }
    if (c.caps.authStatus) await c.authStatus?.().catch(() => undefined);
    return c;
  }

  private setup(init: Obj): void {
    const caps = isObj(init.agentCapabilities) ? init.agentCapabilities : {};
    const prompt = isObj(caps.promptCapabilities) ? caps.promptCapabilities : {};
    const mcp = isObj(caps.mcpCapabilities) ? caps.mcpCapabilities : {};
    const s = isObj(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
    const auth = isObj(caps.auth) ? caps.auth : {};
    const info = isObj(init.agentInfo) ? init.agentInfo : {};
    this.agentInfo = {
      name: typeof info.name === "string" ? info.name : "agent",
      ...(typeof info.version === "string" ? { version: info.version } : {}),
      ...(typeof info.title === "string" ? { title: info.title } : {}),
    };
    this.hasLoad = caps.loadSession === true;
    this.hasResume = isObj(s.resume);
    this.hasClose = isObj(s.close);
    this.caps = {
      image: prompt.image === true,
      audio: prompt.audio === true,
      embeddedContext: prompt.embeddedContext === true,
      mcpStdio: true,
      mcpHttp: mcp.http === true,
      additionalDirectories: isObj(s.additionalDirectories),
      delete: isObj(s.delete),
      title: isObj(s.title),
      authStatus: isObj(auth.status),
      list: isObj(s.list),
      resume: this.hasLoad || this.hasResume,
    };
    const meta = isObj(init._meta) ? init._meta : {};
    this.steering = isObj(meta.steering) && meta.steering.supported === true;
    this.authMethods = authMethodsIn(init.authMethods);
    if (isObj(auth.logout)) this.logout = () => this.request(acp.methods.agent.logout, {}).then(() => this.refreshAuth());
    if (this.caps.authStatus) {
      this.authStatus = async () => {
        const st = authStatusIn(await this.request(acp.methods.agent.auth.status, {}));
        this.authState = st.state;
        return st;
      };
    }
    if (this.caps.delete) {
      this.delete = async (sessionId) => {
        await this.ignoreGone(this.request(acp.methods.agent.session.delete, { sessionId }));
        await this.forget(sessionId);
      };
    }
    if (this.caps.title) {
      this.setTitle = async (sessionId, title) => {
        await this.request(acp.methods.agent.session.setTitle, { sessionId, title });
      };
    }
  }

  private app() {
    const app = acp
      .client({ name: "shipwreck" })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => this.onPermission(ctx.params, ctx.signal))
      .onRequest(acp.methods.client.elicitation.create, (ctx) => this.onElicitation(ctx.params, ctx.signal))
      .onNotification(acp.methods.client.session.update, (ctx) => {
        for (const e of this.upgrader.map(ctx.params.sessionId, ctx.params.update)) {
          this.reported.note(e);
          this.emit(e);
        }
      })
      .onNotification(acp.methods.client.elicitation.complete, (ctx) =>
        this.emit({ t: "elicitation.complete", elicitationId: String((ctx.params as Obj).elicitationId ?? "") }),
      )
      .onNotification(acp.methods.client.auth.statusUpdate, (ctx) => {
        const st = authStatusIn(ctx.params);
        this.authState = st.state;
        this.authEvents.fire(st);
      })
      .onRequest(acp.methods.client.terminal.create, (ctx) => this.terminals!.create(ctx.params, this.cwds.get(ctx.params.sessionId)))
      .onRequest(acp.methods.client.terminal.output, (ctx) => this.terminals!.output(ctx.params.terminalId))
      .onRequest(acp.methods.client.terminal.waitForExit, (ctx) => this.terminals!.waitForExit(ctx.params.terminalId))
      .onRequest(acp.methods.client.terminal.kill, async (ctx) => {
        await this.terminals!.kill(ctx.params.terminalId);
        return {};
      })
      .onRequest(acp.methods.client.terminal.release, async (ctx) => {
        await this.terminals!.release(ctx.params.terminalId);
        return {};
      });
    const fs = this.o.fs;
    if (fs) {
      app
        .onRequest(acp.methods.client.fs.readTextFile, async (ctx) => ({
          content: await fs.readTextFile(ctx.params.path, ctx.params.line, ctx.params.limit),
        }))
        .onRequest(acp.methods.client.fs.writeTextFile, async (ctx) => {
          // The before-image is recorded first, so the write can be reviewed and undone.
          await this.h.beforeWrite?.(ctx.params.sessionId, ctx.params.path);
          await fs.writeTextFile(ctx.params.path, ctx.params.content);
          return {};
        });
    }
    return app;
  }

  private request<M extends acp.AgentRequestMethod>(method: M, params: unknown) {
    return this.conn.agent.request(method, params as acp.AgentRequestParamsByMethod[M]);
  }

  private async ignoreGone(p: Promise<unknown>): Promise<void> {
    try {
      await p;
    } catch (e) {
      if (codeOf(e) !== SESSION_NOT_FOUND) throw e;
    }
  }

  protected onExited(): void {
    this.conn?.close();
    for (const sessionId of this.busy) {
      this.emit({ t: "state", sessionId, state: "idle", stopReason: null, error: { message: "The agent process exited" } });
    }
    this.busy.clear();
  }

  /* ---------------- inbound requests ---------------- */

  private async onPermission(p: acp.RequestPermissionRequest, wire: AbortSignal): Promise<acp.RequestPermissionResponse> {
    const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    const { signal, done } = this.askSignal(p.sessionId, wire);
    let close: ((answer: PermissionAnswer) => void) | undefined;
    try {
      const raw = p.toolCall as unknown as Obj;
      const toolCallId = String(raw.toolCallId ?? "");
      const patch = toolPatchIn(raw);
      // v1 carries the prompt copy in the tool call's title; it must not rename the tool.
      const title = typeof patch.title === "string" && patch.title ? patch.title : "Allow this action?";
      delete patch.title;
      const options = permissionOptionsIn(p.options);
      const tool = subjectTool(this.reported, p.sessionId, toolCallId, patch);
      if (tool.open) this.emit(tool.open);
      close = (answer) => {
        const e = tool.close(answer, options);
        if (e) this.emit(e);
      };
      const ask: PermissionAsk = {
        sessionId: p.sessionId,
        requestId: `${this.prefix}perm-${++this.asks}`,
        title,
        description: null,
        options,
        subject: { type: "tool_call", toolCallId, patch },
      };
      const answer = await this.h.requestPermission(ask, signal);
      const sent: PermissionAnswer = signal.aborted || answer.outcome !== "selected" ? { outcome: "cancelled" } : answer;
      close(sent);
      return sent.outcome === "selected" ? { outcome: { outcome: "selected", optionId: sent.optionId } } : cancelled;
    } catch {
      close?.({ outcome: "cancelled" });
      return cancelled;
    } finally {
      done();
    }
  }

  private async onElicitation(p: unknown, wire: AbortSignal): Promise<acp.CreateElicitationResponse> {
    const r = isObj(p) ? p : {};
    const sessionId = typeof r.sessionId === "string" ? r.sessionId : undefined;
    const { signal, done } = this.askSignal(sessionId, wire);
    try {
      const base = {
        requestId: `${this.prefix}elicit-${++this.asks}`,
        message: String(r.message ?? ""),
        ...(sessionId ? { sessionId } : {}),
        ...(typeof r.toolCallId === "string" ? { toolCallId: r.toolCallId } : {}),
      };
      let ask: ElicitationAsk;
      if (r.mode === "form" && isObj(r.requestedSchema)) ask = { ...base, mode: "form", schema: r.requestedSchema as never };
      else if (r.mode === "url") ask = { ...base, mode: "url", elicitationId: String(r.elicitationId ?? ""), url: String(r.url ?? "") };
      else return { action: "cancel" } as acp.CreateElicitationResponse;
      const a = await this.h.elicit(ask, signal);
      if (signal.aborted) return { action: "cancel" } as acp.CreateElicitationResponse;
      if (a.action === "accept") return { action: "accept", ...(a.content ? { content: a.content } : {}) } as acp.CreateElicitationResponse;
      return { action: a.action === "decline" ? "decline" : "cancel" } as acp.CreateElicitationResponse;
    } catch {
      return { action: "cancel" } as acp.CreateElicitationResponse;
    } finally {
      done();
    }
  }

  /* ---------------- sessions ---------------- */

  private refuseUnauthenticated(): void {
    if (this.authState === "unauthenticated") throw Object.assign(new Error("Authentication required"), { code: AUTH_REQUIRED });
  }

  private setupParams(p: { cwd: string; additionalDirectories?: string[]; mcpServers: McpServerSpec[] }) {
    const { servers } = mcpServersOut(p.mcpServers, 1, { stdio: true, http: this.caps.mcpHttp });
    return {
      cwd: p.cwd,
      mcpServers: servers,
      ...(this.caps.additionalDirectories && p.additionalDirectories?.length ? { additionalDirectories: p.additionalDirectories } : {}),
    };
  }

  async newSession(p: { cwd: string; additionalDirectories?: string[]; mcpServers: McpServerSpec[] }): Promise<SessionSetup> {
    this.refuseUnauthenticated();
    const r = await this.request(acp.methods.agent.session.new, this.setupParams(p));
    this.cwds.set(r.sessionId, p.cwd);
    return { sessionId: r.sessionId, configOptions: this.upgrader.setup(r.sessionId, r.configOptions, r.modes), commands: [], state: "idle" };
  }

  async resume(p: {
    sessionId: string;
    cwd: string;
    additionalDirectories?: string[];
    mcpServers: McpServerSpec[];
    replay: boolean;
  }): Promise<SessionSetup> {
    this.refuseUnauthenticated();
    const params = { sessionId: p.sessionId, ...this.setupParams(p) };
    // `session/load` replays history; `session/resume` reattaches without it.
    const load = this.hasLoad && (p.replay || !this.hasResume);
    if (!load && !this.hasResume) throw new Error("This agent cannot reopen sessions");
    this.cwds.set(p.sessionId, p.cwd);
    this.upgrader.breakMessages(p.sessionId);
    const r = load
      ? await this.request(acp.methods.agent.session.load, params)
      : await this.request(acp.methods.agent.session.resume, params);
    this.upgrader.breakMessages(p.sessionId);
    const setup: SessionSetup = {
      sessionId: p.sessionId,
      configOptions: this.upgrader.setup(p.sessionId, r.configOptions, r.modes),
      commands: [],
      state: "idle",
    };
    // A v1 replay has no completion marker; without load there is no replay at all.
    if (p.replay && !load) setup.replayTruncated = true;
    return setup;
  }

  async *list(p: { cwd?: string }): AsyncIterable<SessionSummary> {
    if (!this.caps.list) return;
    let cursor: string | null | undefined;
    do {
      const r = await this.request(acp.methods.agent.session.list, {
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(cursor !== undefined && cursor !== null ? { cursor } : {}),
      });
      for (const s of r.sessions) {
        yield {
          sessionId: s.sessionId,
          cwd: s.cwd,
          ...(s.additionalDirectories ? { additionalDirectories: s.additionalDirectories } : {}),
          title: s.title ?? null,
          updatedAt: s.updatedAt ?? null,
        };
      }
      cursor = r.nextCursor;
    } while (cursor !== undefined && cursor !== null);
  }

  async close(sessionId: string): Promise<void> {
    try {
      if (this.hasClose) await this.ignoreGone(this.request(acp.methods.agent.session.close, { sessionId }));
    } finally {
      await this.forget(sessionId);
    }
  }

  private async forget(sessionId: string): Promise<void> {
    this.abortAsks(sessionId);
    this.upgrader.forget(sessionId);
    this.reported.forget(sessionId);
    this.cwds.delete(sessionId);
    await this.terminals?.killSession(sessionId);
  }

  /* ---------------- turns ---------------- */

  /**
   * The v1 prompt RPC lasts the whole turn: resolve once it is sent, and
   * report the turn through `state` events. A prompt during a turn steers
   * when the agent supports it; otherwise it is refused and the engine
   * queues it.
   */
  async prompt(sessionId: string, blocks: ContentBlock[], o: { idempotencyKey: string; signal?: AbortSignal }): Promise<{ messageId: string }> {
    if (o.signal?.aborted) throw o.signal.reason ?? new Error("aborted");
    const messageId = randomUUID();
    const prompt = contentOut(blocks);
    if (this.busy.has(sessionId)) {
      if (!this.steering) throw Object.assign(new Error("A prompt is already running in this session"), { code: "busy" });
      await this.conn.agent.request(STEERING_METHOD, { sessionId, prompt });
      this.emit({ t: "message.upsert", sessionId, kind: "user", messageId, content: blocks });
      return { messageId };
    }
    this.busy.add(sessionId);
    this.upgrader.breakMessages(sessionId);
    this.emit({ t: "message.upsert", sessionId, kind: "user", messageId, content: blocks });
    this.emit({ t: "state", sessionId, state: "running" });
    void this.request(acp.methods.agent.session.prompt, { sessionId, prompt }).then(
      (r) => this.turnEnded(sessionId, typeof r.stopReason === "string" ? r.stopReason : null),
      (e: unknown) => this.turnEnded(sessionId, null, e),
    );
    return { messageId };
  }

  private turnEnded(sessionId: string, stopReason: string | null, error?: unknown): void {
    if (!this.busy.delete(sessionId)) return;
    this.upgrader.breakMessages(sessionId);
    if (error === undefined) this.emit({ t: "state", sessionId, state: "idle", stopReason });
    else this.emit({ t: "state", sessionId, state: "idle", stopReason: null, error: errorOf(error) as { code?: number; message: string } });
  }

  cancel(sessionId: string): void {
    void this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => undefined);
    this.abortAsks(sessionId);
    void this.terminals?.killSession(sessionId);
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<ConfigOption[]> {
    let options: ConfigOption[];
    if (configId === V1_MODE_CONFIG_ID) {
      await this.request(acp.methods.agent.session.setMode, { sessionId, modeId: String(value) });
      options = this.upgrader.modeSet(sessionId, String(value));
    } else {
      const r = await this.request(
        acp.methods.agent.session.setConfigOption,
        typeof value === "boolean" ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, value },
      );
      options = this.upgrader.optionsSet(sessionId, r.configOptions);
    }
    this.emit({ t: "config", sessionId, options });
    return options;
  }

  /* ---------------- auth ---------------- */

  async login(methodId: string): Promise<void> {
    await this.request(acp.methods.agent.authenticate, { methodId });
    await this.refreshAuth();
  }

  private async refreshAuth(): Promise<void> {
    this.authState = undefined;
    if (this.authStatus) await this.authStatus().catch(() => undefined);
  }
}
