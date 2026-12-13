/**
 * AgentClient over ACP v2 (SDK `experimental/v2`). Events pass through
 * v2/events.ts; requests map one to one onto v2 methods.
 */
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import type {
  AgentCaps,
  AgentClient,
  AuthMethod,
  AuthStatus,
  ClientHandlers,
  ConfigOption,
  ContentBlock,
  DomainEvent,
  ElicitationAsk,
  McpServerSpec,
  PermissionAnswer,
  PermissionAsk,
  PermissionSubject,
  SessionSetup,
  SessionState,
  SessionSummary,
} from "../../protocol";
import { BaseClient, type Wiring } from "../clientBase";
import {
  AUTH_REQUIRED,
  authMethodsIn,
  authStatusIn,
  commandsIn,
  configOptionsIn,
  contentOut,
  mcpServersOut,
  permissionOptionsIn,
  SESSION_NOT_FOUND,
} from "../convert";
import { ReportedTools, subjectTool } from "../askTools";
import { toolPatchIn, V2Events } from "./events";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const codeOf = (e: unknown) => (isObj(e) && typeof e.code === "number" ? e.code : undefined);

let clients = 0;

export interface V2ClientOptions {
  clientInfo: { name: string; title?: string; version: string };
  /** Abort the initialize exchange (the launcher's deadline). */
  signal?: AbortSignal;
}

export class V2Client extends BaseClient implements AgentClient {
  readonly protocol = 2 as const;
  agentInfo: { name: string; version?: string; title?: string } = { name: "agent" };
  caps!: AgentCaps;
  authMethods: AuthMethod[] = [];
  /** Advertised extensions from `initialize._meta`, read by nothing yet. */
  meta: Obj = {};

  private conn!: v2.ClientConnection;
  private readonly mapper = new V2Events();
  private readonly reported = new ReportedTools();
  private readonly prefix = `c${++clients}-`;
  private asks = 0;
  private readonly states = new Map<string, SessionState>();
  private readonly replays = new Map<string, { complete: boolean }>();
  private readonly cancellable = new Set<string>();
  private authState: AuthStatus["state"] | undefined;
  /** Present only when `authMethods` is non-empty (the client MUST NOT call it otherwise). */
  logout?: () => Promise<void>;
  /** Present only when the agent advertises `auth.status`. */
  authStatus?: () => Promise<AuthStatus>;
  delete?: (sessionId: string) => Promise<void>;
  setTitle?: (sessionId: string, title: string) => Promise<void>;

  private constructor(
    w: Wiring,
    private readonly h: ClientHandlers,
  ) {
    super(w);
  }

  /**
   * Connect on a fresh view of the channel and initialize through the SDK
   * (after a v1/v2 probe this is the spec-sanctioned repeat). Rejects with
   * the agent's error when initialize fails; the channel stays usable.
   */
  static async connect(w: Wiring, h: ClientHandlers, o: V2ClientOptions): Promise<V2Client> {
    const c = new V2Client(w, h);
    c.conn = c.app().connect(w.channel.view());
    try {
      const init = await c.conn.agent.request(
        v2.methods.agent.initialize,
        { protocolVersion: 2, info: o.clientInfo, capabilities: { auth: { terminal: {} }, elicitation: { form: {}, url: {} } } },
        o.signal ? { cancellationSignal: o.signal, stopWaitingOnCancel: true } : undefined,
      );
      if (init.protocolVersion !== 2) throw new Error(`The agent selected ACP version ${String(init.protocolVersion)}`);
      c.setup(init);
    } catch (e) {
      c.conn.close();
      throw e;
    }
    if (c.caps.authStatus) {
      // Known before session/new, so an unauthenticated agent costs no failed session/new.
      await c.authStatus?.().catch(() => undefined);
    }
    return c;
  }

  private setup(init: v2.InitializeResponse): void {
    const caps = isObj(init.capabilities) ? (init.capabilities as Obj) : {};
    const s = isObj(caps.session) ? caps.session : undefined;
    const prompt = s && isObj(s.prompt) ? s.prompt : {};
    const mcp = s && isObj(s.mcp) ? s.mcp : {};
    const on = (v: unknown) => isObj(v);
    this.agentInfo = { name: init.info?.name ?? "agent", version: init.info?.version, ...(init.info?.title ? { title: init.info.title } : {}) };
    this.caps = {
      image: on(prompt.image),
      audio: on(prompt.audio),
      embeddedContext: on(prompt.embeddedContext),
      mcpStdio: on(mcp.stdio),
      mcpHttp: on(mcp.http),
      additionalDirectories: !!s && on(s.additionalDirectories),
      delete: !!s && on(s.delete),
      title: !!s && on(s.title),
      authStatus: isObj(caps.auth) && on(caps.auth.status),
      list: true,
      resume: true,
    };
    this.meta = isObj(init._meta) ? init._meta : {};
    this.authMethods = authMethodsIn(init.authMethods);
    if (this.authMethods.length) this.logout = () => this.request(v2.methods.agent.auth.logout, {}).then(() => this.refreshAuth());
    if (this.caps.authStatus) {
      this.authStatus = async () => {
        const st = authStatusIn(await this.request(v2.methods.agent.auth.status, {}));
        this.authState = st.state;
        return st;
      };
    }
    if (this.caps.delete) {
      this.delete = (sessionId) => this.ignoreGone(this.request(v2.methods.agent.session.delete, { sessionId })).then(() => this.forget(sessionId));
    }
    if (this.caps.title) {
      this.setTitle = async (sessionId, title) => {
        await this.request(v2.methods.agent.session.setTitle, { sessionId, title });
      };
    }
  }

  private app() {
    return v2
      .client({ name: "shipwreck" })
      .onRequest(v2.methods.client.session.requestPermission, (ctx) => this.onPermission(ctx.params, ctx.signal))
      .onRequest(v2.methods.client.elicitation.create, (ctx) => this.onElicitation(ctx.params, ctx.signal))
      .onNotification(v2.methods.client.session.update, (ctx) => this.onUpdate(ctx.params.sessionId, ctx.params.update))
      .onNotification(v2.methods.client.elicitation.complete, (ctx) =>
        this.emit({ t: "elicitation.complete", elicitationId: ctx.params.elicitationId }),
      )
      .onNotification(v2.methods.client.auth.statusUpdate, (ctx) => {
        const st = authStatusIn(ctx.params);
        this.authState = st.state;
        this.authEvents.fire(st);
      });
  }

  /** Typed request with loose params: shapes are built by convert.ts. */
  private request<M extends v2.AgentRequestMethod>(method: M, params: unknown, options?: v2.SendRequestOptions) {
    return this.conn.agent.request(method, params as v2.AgentRequestParamsByMethod[M], options);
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
  }

  /* ---------------- inbound ---------------- */

  private onUpdate(sessionId: string, update: unknown): void {
    for (const e of this.mapper.map(sessionId, update)) {
      this.reported.note(e);
      this.track(e);
      this.emit(e);
    }
  }

  private track(e: DomainEvent): void {
    switch (e.t) {
      case "state":
        this.states.set(e.sessionId, e.state);
        return;
      case "replay.complete": {
        const r = this.replays.get(e.sessionId);
        if (r) r.complete = true;
        return;
      }
      case "tool.upsert": {
        const key = `${e.sessionId}\u0000tool\u0000${e.toolCallId}`;
        if (e.patch.canCancel === true) this.cancellable.add(key);
        else if (e.patch.canCancel !== undefined) this.cancellable.delete(key);
        if (e.patch.status === "completed" || e.patch.status === "failed" || e.patch.status === "cancelled") this.cancellable.delete(key);
        return;
      }
      case "terminal.update": {
        const key = `${e.sessionId}\u0000term\u0000${e.terminalId}`;
        if (e.patch.canCancel === true) this.cancellable.add(key);
        else if (e.patch.canCancel !== undefined || e.patch.exitStatus) this.cancellable.delete(key);
        return;
      }
      default:
        return;
    }
  }

  private async onPermission(p: v2.RequestPermissionRequest, wire: AbortSignal): Promise<v2.RequestPermissionResponse> {
    const cancelled: v2.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    const { signal, done } = this.askSignal(p.sessionId, wire);
    let close: ((answer: PermissionAnswer) => void) | undefined;
    try {
      const subject = this.subjectIn(p.subject);
      const options = permissionOptionsIn(p.options);
      if (subject?.type === "tool_call") {
        const tool = subjectTool(this.reported, p.sessionId, subject.toolCallId, subject.patch);
        if (tool.open) this.emit(tool.open);
        close = (answer) => {
          const e = tool.close(answer, options);
          if (e) this.emit(e);
        };
      }
      const ask: PermissionAsk = {
        sessionId: p.sessionId,
        requestId: `${this.prefix}perm-${++this.asks}`,
        title: p.title,
        description: p.description ?? null,
        options,
        ...(subject ? { subject } : {}),
      };
      const answer = await this.h.requestPermission(ask, signal);
      const sent: PermissionAnswer = signal.aborted || answer.outcome !== "selected" ? { outcome: "cancelled" } : answer;
      close?.(sent);
      return sent.outcome === "selected" ? { outcome: { outcome: "selected", optionId: sent.optionId } } : cancelled;
    } catch {
      close?.({ outcome: "cancelled" });
      return cancelled;
    } finally {
      done();
    }
  }

  /** A tool call subject patches the tool before the card shows (askTools.ts); the prompt title never retitles it. */
  private subjectIn(raw: unknown): PermissionSubject | undefined {
    if (!isObj(raw)) return undefined;
    if (raw.type === "tool_call" && isObj(raw.toolCall)) {
      return { type: "tool_call", toolCallId: String(raw.toolCall.toolCallId ?? ""), patch: toolPatchIn(raw.toolCall) };
    }
    if (raw.type === "command") {
      return {
        type: "command",
        command: String(raw.command ?? ""),
        cwd: String(raw.cwd ?? ""),
        toolCallId: typeof raw.toolCallId === "string" ? raw.toolCallId : null,
        terminalId: typeof raw.terminalId === "string" ? raw.terminalId : null,
      };
    }
    return undefined;
  }

  private async onElicitation(p: v2.CreateElicitationRequest, wire: AbortSignal): Promise<v2.CreateElicitationResponse> {
    const r = p as unknown as Obj;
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
      else return { action: "cancel" };
      const a = await this.h.elicit(ask, signal);
      if (signal.aborted) return { action: "cancel" };
      if (a.action === "accept") return { action: "accept", ...(a.content ? { content: a.content } : {}) } as v2.CreateElicitationResponse;
      return a.action === "decline" ? { action: "decline" } : { action: "cancel" };
    } catch {
      return { action: "cancel" };
    } finally {
      done();
    }
  }

  /* ---------------- sessions ---------------- */

  private refuseUnauthenticated(): void {
    // auth/status said so; session/new would fail with auth_required anyway.
    if (this.authState === "unauthenticated") {
      throw Object.assign(new Error("Authentication required"), { code: AUTH_REQUIRED });
    }
  }

  private setupParams(p: { cwd: string; additionalDirectories?: string[]; mcpServers: McpServerSpec[] }) {
    const { servers } = mcpServersOut(p.mcpServers, 2, { stdio: this.caps.mcpStdio, http: this.caps.mcpHttp });
    return {
      cwd: p.cwd,
      mcpServers: servers,
      ...(this.caps.additionalDirectories && p.additionalDirectories?.length ? { additionalDirectories: p.additionalDirectories } : {}),
    };
  }

  async newSession(p: { cwd: string; additionalDirectories?: string[]; mcpServers: McpServerSpec[] }): Promise<SessionSetup> {
    this.refuseUnauthenticated();
    const r = await this.request(v2.methods.agent.session.new, this.setupParams(p));
    return {
      sessionId: r.sessionId,
      configOptions: configOptionsIn(r.configOptions),
      commands: commandsIn(r.availableCommands, 2),
      state: this.states.get(r.sessionId) ?? "idle",
    };
  }

  async resume(p: {
    sessionId: string;
    cwd: string;
    additionalDirectories?: string[];
    mcpServers: McpServerSpec[];
    replay: boolean;
  }): Promise<SessionSetup> {
    this.refuseUnauthenticated();
    if (p.replay && this.replays.has(p.sessionId)) throw new Error("A replaying resume of this session is already pending");
    if (p.replay) this.replays.set(p.sessionId, { complete: false });
    try {
      const r = await this.request(v2.methods.agent.session.resume, {
        sessionId: p.sessionId,
        ...this.setupParams(p),
        ...(p.replay ? { replayFrom: { type: "start" } } : {}),
      });
      const setup: SessionSetup = {
        sessionId: p.sessionId,
        configOptions: configOptionsIn(r.configOptions),
        commands: commandsIn(r.availableCommands, 2),
        // The state snapshot arrives before the response; the response does not mean idle.
        state: this.states.get(p.sessionId) ?? "unknown",
      };
      if (p.replay && !this.replays.get(p.sessionId)?.complete) setup.replayTruncated = true;
      return setup;
    } finally {
      this.replays.delete(p.sessionId);
    }
  }

  async *list(p: { cwd?: string }): AsyncIterable<SessionSummary> {
    let cursor: string | null | undefined;
    do {
      const r = await this.request(v2.methods.agent.session.list, {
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
      // "" is a valid cursor; only null or omitted ends paging.
      cursor = r.nextCursor;
    } while (cursor !== undefined && cursor !== null);
  }

  async close(sessionId: string): Promise<void> {
    try {
      await this.ignoreGone(this.request(v2.methods.agent.session.close, { sessionId }));
    } finally {
      this.forget(sessionId);
    }
  }

  private forget(sessionId: string): void {
    this.abortAsks(sessionId);
    this.mapper.forget(sessionId);
    this.reported.forget(sessionId);
    this.states.delete(sessionId);
    for (const k of this.cancellable) if (k.startsWith(`${sessionId}\u0000`)) this.cancellable.delete(k);
  }

  /* ---------------- turns ---------------- */

  async prompt(sessionId: string, blocks: ContentBlock[], o: { idempotencyKey: string; signal?: AbortSignal }): Promise<{ messageId: string }> {
    const r = await this.request(
      v2.methods.agent.session.prompt,
      { sessionId, prompt: contentOut(blocks), idempotencyKey: o.idempotencyKey },
      o.signal ? { cancellationSignal: o.signal, stopWaitingOnCancel: true } : undefined,
    );
    return { messageId: r.messageId };
  }

  cancel(sessionId: string): void {
    void this.conn.agent.notify(v2.methods.agent.session.cancel, { sessionId }).catch(() => undefined);
  }

  async cancelTool(sessionId: string, toolCallId: string): Promise<void> {
    if (!this.cancellable.has(`${sessionId}\u0000tool\u0000${toolCallId}`)) throw new Error(`Tool call ${toolCallId} cannot be cancelled`);
    await this.request(v2.methods.agent.toolCall.cancel, { sessionId, toolCallId });
  }

  async cancelTerminal(sessionId: string, terminalId: string): Promise<void> {
    if (!this.cancellable.has(`${sessionId}\u0000term\u0000${terminalId}`)) throw new Error(`Terminal ${terminalId} cannot be cancelled`);
    await this.request(v2.methods.agent.terminal.cancel, { sessionId, terminalId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<ConfigOption[]> {
    const r = await this.request(v2.methods.agent.session.setConfigOption, {
      sessionId,
      configId,
      type: typeof value === "boolean" ? "boolean" : "id",
      value,
    });
    const options = configOptionsIn(r.configOptions);
    this.emit({ t: "config", sessionId, options });
    return options;
  }

  /* ---------------- auth ---------------- */

  async login(methodId: string): Promise<void> {
    await this.request(v2.methods.agent.auth.login, { methodId });
    await this.refreshAuth();
  }

  private async refreshAuth(): Promise<void> {
    this.authState = undefined;
    if (this.authStatus) await this.authStatus().catch(() => undefined);
  }
}
