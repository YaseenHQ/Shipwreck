/**
 * In-memory ACP agent for client tests: one implementation per protocol
 * version behind the SDK's protocol router, so every request Shipwreck sends
 * is schema-checked by the SDK before a handler runs.
 *
 * Prompt words follow the upstream test agent's vocabulary where they
 * overlap (`echo <text>`, `wait_for_cancel`, `tool_calls`, `session_updates`,
 * `callbacks`), plus Shipwreck scenarios (`terminal`, `permission`, `elicit`,
 * `background`, `subagent`, `fail`).
 *
 * Self-contained (imports only the SDK) so `fake-agent.mjs` can serve it
 * over stdio.
 */
import * as acp from "@agentclientprotocol/sdk";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";

export interface FakeOptions {
  /** Protocol versions the agent implements. Default both. */
  versions?: (1 | 2)[];
  /**
   * Fault for the first `initialize` only: an error code, an unparseable
   * result, or a reply naming another protocol version.
   */
  firstInit?: { error: number } | "unparseable" | { version: number };
  /** `session/new` fails with auth_required until `auth/login` / `authenticate`. */
  authRequired?: boolean;
  /** v2: leave `replay_complete` out of replays. */
  omitReplayComplete?: boolean;
  /** v1: advertise the `_session/steering` extension. Default true. */
  steering?: boolean;
  /** v2 session capabilities to advertise. Default all true. */
  caps?: { mcpStdio?: boolean; mcpHttp?: boolean; additionalDirectories?: boolean };
}

export interface FakeStats {
  initializes: number;
  /** Every request and notification method the agent received, in order. */
  calls: string[];
  failedSessionNew: number;
  prompts: { sessionId: string; idempotencyKey?: string | null; text: string }[];
  steered: string[];
  /** `$/cancel_request` the agent sent for its own pending requests. */
  cancelledRequests: number;
  writes: { path: string; content: string }[];
  /** Params of every `session/new`, `session/resume` and `session/load`. */
  setups: Record<string, unknown>[];
}

type Block = { type: string; text?: string };
const textOf = (blocks: Block[]) => blocks.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("");
const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");

export function fakeAgent(o: FakeOptions = {}): { connect(stream: acp.Stream): unknown; stats: FakeStats } {
  const stats: FakeStats = {
    initializes: 0,
    calls: [],
    failedSessionNew: 0,
    prompts: [],
    steered: [],
    cancelledRequests: 0,
    writes: [],
    setups: [],
  };
  const shared = { authed: !o.authRequired, firstInitDone: false };
  const versions = o.versions ?? [1, 2];
  const router = v2.agentProtocolRouter();
  if (versions.includes(1)) router.withV1(fakeV1(o, stats, shared));
  if (versions.includes(2)) router.withV2(fakeV2(o, stats, shared));
  return {
    stats,
    connect(stream: acp.Stream) {
      return router.connect(faulty(stream, o, stats, shared));
    },
  };
}

/** Counts initializes and injects the first-initialize fault in front of the router. */
function faulty(stream: acp.Stream, o: FakeOptions, stats: FakeStats, shared: { firstInitDone: boolean }): acp.Stream {
  const out = stream.writable.getWriter();
  const send = (m: unknown) => out.write(m as acp.AnyMessage);
  const readable = stream.readable.pipeThrough(
    new TransformStream<acp.AnyMessage, acp.AnyMessage>({
      transform(m, c) {
        const r = m as { method?: string; id?: string | number; params?: { protocolVersion?: number } };
        if (r.method === "initialize") {
          stats.initializes++;
          if (!shared.firstInitDone && o.firstInit) {
            shared.firstInitDone = true;
            const f = o.firstInit;
            if (f === "unparseable") void send({ jsonrpc: "2.0", id: r.id, result: { hello: "world" } });
            else if ("error" in f)
              void send({ jsonrpc: "2.0", id: r.id, error: { code: f.error, message: "initialize rejected", data: { requested: r.params?.protocolVersion, supported: [1] } } });
            else
              void send({
                jsonrpc: "2.0",
                id: r.id,
                result: { protocolVersion: f.version, info: { name: "fake", version: "1" }, agentInfo: { name: "fake", version: "1" } },
              });
            return;
          }
          shared.firstInitDone = true;
        }
        if (r.method) stats.calls.push(r.method);
        c.enqueue(m);
      },
    }),
  );
  const writable = new WritableStream<acp.AnyMessage>({
    write: (m) => {
      if ((m as { method?: string }).method === "$/cancel_request") stats.cancelledRequests++;
      return send(m);
    },
    close: () => out.close(),
    abort: (e) => out.abort(e),
  });
  return { readable, writable };
}

/* ======================= v2 ======================= */

interface V2Session {
  id: string;
  cwd: string;
  busy: boolean;
  held: (() => void)[];
  keys: Map<string, string>;
  history: v2.SessionUpdate[];
  cancel?: () => void;
  /** session/cancel arrived before the turn installed its cancel hook. */
  cancelRequested?: boolean;
  pending: AbortController[];
  title?: string;
  mode: string;
  fast: boolean;
}

function v2ConfigOptions(s: V2Session): v2.SessionConfigOption[] {
  return [
    {
      type: "select",
      configId: "mode",
      name: "Mode",
      category: "mode",
      currentValue: s.mode,
      options: [
        { value: "ask", name: "Ask" },
        { value: "code", name: "Code" },
      ],
    },
    { type: "boolean", configId: "fast", name: "Fast", category: "speed", currentValue: s.fast },
  ];
}

const V2_COMMANDS = [
  { type: "command", name: "review", description: "Review the changes", input: { type: "text", hint: "what to review" } },
  { type: "_skill", name: "secret", description: "not a slash command" },
] as unknown as v2.AvailableCommand[];

function fakeV2(o: FakeOptions, stats: FakeStats, shared: { authed: boolean }) {
  const sessions = new Map<string, V2Session>();
  let n = 0;
  const get = (id: string) => {
    const s = sessions.get(id);
    if (!s) throw acp.RequestError.sessionNotFound(id);
    return s;
  };
  const c = { mcpStdio: true, mcpHttp: true, additionalDirectories: true, ...o.caps };
  const mcpCaps: v2.McpCapabilities = { ...(c.mcpStdio ? { stdio: {} } : {}), ...(c.mcpHttp ? { http: {} } : {}) };

  return v2
    .agent({ name: "fake-v2" })
    .onRequest(v2.methods.agent.initialize, () => ({
      protocolVersion: 2,
      info: { name: "fake", title: "Fake Agent", version: "2.0.0" },
      capabilities: {
        session: {
          prompt: { image: {}, embeddedContext: {} },
          mcp: mcpCaps,
          delete: {},
          title: {},
          ...(c.additionalDirectories ? { additionalDirectories: {} } : {}),
        },
        auth: { status: {} },
      },
      authMethods: [{ type: "agent", methodId: "login", name: "Log in" }],
    }))
    .onRequest(v2.methods.agent.auth.login, async (ctx) => {
      shared.authed = true;
      await ctx.client.notify(v2.methods.client.auth.statusUpdate, { state: "authenticated", accounts: [{ label: "me" }] });
      return {};
    })
    .onRequest(v2.methods.agent.auth.logout, () => {
      shared.authed = !o.authRequired;
      return {};
    })
    .onRequest(v2.methods.agent.auth.status, () => ({ state: shared.authed ? "authenticated" : "unauthenticated" }))
    .onRequest(v2.methods.agent.session.new, (ctx) => {
      stats.setups.push(ctx.params as Record<string, unknown>);
      if (!shared.authed) {
        stats.failedSessionNew++;
        throw acp.RequestError.authRequired();
      }
      v2.assertSupportedMcpServers(ctx.params.mcpServers, mcpCaps);
      const s: V2Session = {
        id: `s${++n}`,
        cwd: ctx.params.cwd,
        busy: false,
        held: [],
        keys: new Map(),
        history: [],
        pending: [],
        mode: "ask",
        fast: false,
      };
      sessions.set(s.id, s);
      return { sessionId: s.id, configOptions: v2ConfigOptions(s), availableCommands: V2_COMMANDS };
    })
    .onRequest(v2.methods.agent.session.resume, async (ctx) => {
      stats.setups.push(ctx.params as Record<string, unknown>);
      const s = get(ctx.params.sessionId);
      const up = (u: v2.SessionUpdate) => ctx.client.notify(v2.methods.client.session.update, { sessionId: s.id, update: u });
      if (ctx.params.replayFrom) {
        for (const u of s.history) await up(u);
        if (!o.omitReplayComplete) await up({ sessionUpdate: "replay_complete" });
      }
      await up({ sessionUpdate: "state_update", state: s.busy ? "running" : "idle", stopReason: null } as v2.SessionUpdate);
      return { configOptions: v2ConfigOptions(s), availableCommands: V2_COMMANDS };
    })
    .onRequest(v2.methods.agent.session.list, (ctx) => {
      const all = [...sessions.values()].map((s) => ({ sessionId: s.id, cwd: s.cwd, title: s.title ?? null }));
      // Page one ends with "", a valid cursor; page two ends paging.
      if (!ctx.params.cursor && ctx.params.cursor !== "") return { sessions: all.slice(0, 1), nextCursor: "" };
      return { sessions: all.slice(1), nextCursor: null };
    })
    .onRequest(v2.methods.agent.session.close, (ctx) => {
      const s = get(ctx.params.sessionId);
      for (const p of s.pending) p.abort();
      sessions.delete(s.id);
      return {};
    })
    .onRequest(v2.methods.agent.session.delete, (ctx) => {
      get(ctx.params.sessionId);
      sessions.delete(ctx.params.sessionId);
      return {};
    })
    .onRequest(v2.methods.agent.session.setTitle, (ctx) => {
      const s = get(ctx.params.sessionId);
      s.title = ctx.params.title.trim();
      return { title: s.title };
    })
    .onRequest(v2.methods.agent.session.setConfigOption, (ctx) => {
      const s = get(ctx.params.sessionId);
      const p = ctx.params as { configId: string; value: unknown };
      if (p.configId === "mode") s.mode = String(p.value);
      else if (p.configId === "fast") s.fast = p.value === true;
      else throw acp.RequestError.invalidParams({ configId: p.configId });
      return { configOptions: v2ConfigOptions(s) };
    })
    .onRequest(v2.methods.agent.toolCall.cancel, async (ctx) => {
      const s = get(ctx.params.sessionId);
      await ctx.client.notify(v2.methods.client.session.update, {
        sessionId: s.id,
        update: { sessionUpdate: "tool_call_update", toolCallId: ctx.params.toolCallId, status: "cancelled", capabilities: null },
      });
      return {};
    })
    .onRequest(v2.methods.agent.terminal.cancel, async (ctx) => {
      const s = get(ctx.params.sessionId);
      await ctx.client.notify(v2.methods.client.session.update, {
        sessionId: s.id,
        update: { sessionUpdate: "terminal_update", terminalId: ctx.params.terminalId, exitStatus: { signal: "SIGTERM" }, capabilities: null },
      });
      return {};
    })
    .onNotification(v2.methods.agent.session.cancel, (ctx) => {
      const s = sessions.get(ctx.params.sessionId);
      for (const p of s?.pending ?? []) p.abort();
      if (s?.cancel) s.cancel();
      else if (s?.busy) s.cancelRequested = true;
    })
    .onRequest(v2.methods.agent.session.prompt, async (ctx) => {
      const s = get(ctx.params.sessionId);
      const key = ctx.params.idempotencyKey ?? undefined;
      const text = textOf(ctx.params.prompt as Block[]);
      stats.prompts.push({ sessionId: s.id, idempotencyKey: key, text });
      if (key && s.keys.has(key)) return { messageId: s.keys.get(key)! };
      const messageId = `u${++n}`;
      if (key) s.keys.set(key, messageId);
      // A prompt during active work is held, never rejected.
      if (s.busy) await new Promise<void>((r) => s.held.push(r));
      s.busy = true;
      const up = (u: v2.SessionUpdate, sessionId = s.id) => {
        if (sessionId === s.id) s.history.push(u);
        return ctx.client.notify(v2.methods.client.session.update, { sessionId, update: u });
      };
      await up({ sessionUpdate: "user_message", messageId, content: ctx.params.prompt });
      await up({ sessionUpdate: "state_update", state: "running" });
      setTimeout(() => void runV2Turn(s, text, up, ctx.client, stats).catch(() => undefined), 0);
      return { messageId };
    });
}

async function runV2Turn(
  s: V2Session,
  text: string,
  up: (u: v2.SessionUpdate, sessionId?: string) => Promise<void>,
  client: v2.AgentContext,
  _stats: FakeStats,
): Promise<void> {
  const [word, ...rest] = text.trim().split(/\s+/);
  const idle = async (stopReason: string | null, extra: Record<string, unknown> = {}) => {
    await up({ sessionUpdate: "state_update", state: "idle", stopReason, ...extra } as v2.SessionUpdate);
    s.busy = false;
    s.cancel = undefined;
    s.cancelRequested = false;
    s.held.shift()?.();
  };
  const say = (msg: string, messageId = "a1") => up({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: msg } });
  switch (word) {
    case "wait_for_cancel":
      if (s.cancelRequested) return idle("cancelled");
      s.cancel = () => void idle("cancelled");
      return;
    case "permission": {
      const ac = new AbortController();
      s.pending.push(ac);
      s.cancel = () => undefined;
      const toolCall = { toolCallId: "t1", title: "Write file", kind: "edit", status: "pending" } as v2.ToolCallUpdate;
      await up({ sessionUpdate: "tool_call_update", ...toolCall });
      let outcome = "error";
      try {
        const r = await client.request(
          v2.methods.client.session.requestPermission,
          {
            sessionId: s.id,
            title: "Allow writing a.txt?",
            subject: { type: "tool_call", toolCall: { toolCallId: "t1", rawInput: { path: "/w/a.txt" } } },
            options: [
              { optionId: "yes", name: "Allow", kind: "allow_once" },
              { optionId: "no", name: "Reject", kind: "reject_once" },
            ],
          },
          { cancellationSignal: ac.signal, stopWaitingOnCancel: true },
        );
        outcome = r.outcome.outcome === "selected" ? (r.outcome as { optionId: string }).optionId : "cancelled";
      } catch {
        outcome = "cancelled";
      }
      await say(`permission:${outcome}`);
      return idle(ac.signal.aborted ? "cancelled" : "end_turn");
    }
    case "elicit": {
      const r = await client.request(v2.methods.client.elicitation.create, {
        sessionId: s.id,
        mode: "form",
        message: "Pick a name",
        requestedSchema: { type: "object", properties: { name: { type: "string" } } },
      } as v2.CreateElicitationRequest);
      await say(`elicit:${r.action}`);
      return idle("end_turn");
    }
    case "tool_calls": {
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Edit a.ts", kind: "edit", status: "pending", locations: [{ path: "/w/a.ts", line: 0 }], capabilities: { cancel: {} }, _meta: { a: 1, b: 2 } });
      await up({ sessionUpdate: "tool_call_content_chunk", toolCallId: "t1", content: { type: "content", content: { type: "text", text: "working" } } });
      await up({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: "t1",
        content: {
          type: "diff",
          changes: [
            { operation: "modify", path: "/w/a.ts" },
            { operation: "move", oldPath: "/w/b.ts", path: "/w/c.ts" },
            { operation: "add", path: "/w/img.png", fileType: "binary" },
          ],
          patch: { format: "git_patch", text: "diff --git /w/a.ts /w/a.ts\n@@ -1 +1 @@\n-x\n+y\n@@ -9 +9 @@\n-p\n+q\n" },
        },
      });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "paused", _meta: { a: null } });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "_vendor_status" } as v2.SessionUpdate);
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", capabilities: null });
      return idle("end_turn");
    }
    case "terminal": {
      // "héllo ✓\n" split inside the multi-byte characters, plus clipboard and query escapes.
      const bytes = Buffer.from("héllo ✓\n\u001b[31mred\u001b[0m\u001b]52;c;c2VjcmV0\u0007\u001b[6n done", "utf8");
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t2", title: "Run", kind: "execute", status: "in_progress", content: [{ type: "terminal", terminalId: "term1" }] });
      await up({ sessionUpdate: "terminal_update", terminalId: "term1", command: "echo hi", cwd: s.cwd, size: { cols: 80, rows: 24 }, capabilities: { cancel: {} } });
      for (const cut of [[0, 2], [2, 9], [9, 20], [20, bytes.length]]) {
        await up({ sessionUpdate: "terminal_output_chunk", terminalId: "term1", data: b64(bytes.subarray(cut[0], cut[1])) });
      }
      await up({ sessionUpdate: "terminal_update", terminalId: "term1", output: { data: b64("snapshot ✓") }, exitStatus: { exitCode: 0 } });
      return idle("end_turn");
    }
    case "cancellable":
      // A tool call and a terminal that stay open and cancellable after the turn.
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t5", title: "Index", kind: "search", status: "in_progress", capabilities: { cancel: {} } });
      await up({ sessionUpdate: "terminal_update", terminalId: "tc1", command: "watch", cwd: s.cwd, capabilities: { cancel: {} } });
      return idle("end_turn");
    case "background":
      await up({ sessionUpdate: "terminal_update", terminalId: "bg1", command: "npm run dev", cwd: s.cwd, capabilities: { cancel: {} } });
      await idle("end_turn", { background: [{ type: "terminal", terminalId: "bg1" }, { type: "_vendor_job", id: "x" }] });
      await up({ sessionUpdate: "terminal_update", terminalId: "bg1", exitStatus: { exitCode: 0 } });
      await up({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] } as v2.SessionUpdate);
      return;
    case "subagent": {
      const child = `${s.id}.c1`;
      await up({ sessionUpdate: "subagent_update", sessionId: child, title: "Helper", description: "Looks things up", capabilities: { cancel: {} }, state: { state: "running" }, cwd: s.cwd });
      await up({ sessionUpdate: "agent_message_chunk", messageId: "ca1", content: { type: "text", text: "child says hi" } }, child);
      await up({ sessionUpdate: "session_message", messageId: "sm1", senderSessionId: child, recipientSessionId: s.id, content: [{ type: "text", text: "result" }] });
      await up({ sessionUpdate: "subagent_update", sessionId: child, state: { state: "idle", stopReason: "end_turn" }, capabilities: null });
      return idle("end_turn");
    }
    case "fail":
      return idle("error", { error: { code: -32603, message: "model overloaded", data: { retryAfter: 3 } } });
    case "session_updates":
      await up({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "A1 " } });
      await up({ sessionUpdate: "agent_thought_chunk", messageId: "m1", content: { type: "text", text: "thinking" } });
      await up({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "B1 " } });
      await up({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "A2" } });
      await up({ sessionUpdate: "agent_message", messageId: "m2", content: null });
      await up({ sessionUpdate: "plan_update", plan: { type: "items", planId: "p1", entries: [{ content: "step", priority: "high", status: "pending" }] } });
      await up({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p2", content: "# Plan", path: "/w/PLAN.md" } });
      await up({ sessionUpdate: "plan_removed", planId: "p1" });
      await up({ sessionUpdate: "usage_update", used: 10 });
      await up({ sessionUpdate: "session_info_update", title: "Fixing tests" });
      await up({ sessionUpdate: "notice", severity: "warning", title: "Rate limited", description: "slow down" });
      await up({ sessionUpdate: "compaction_update", compactionId: "k1", status: "in_progress" });
      await up({ sessionUpdate: "compaction_summary_chunk", compactionId: "k1", content: { type: "text", text: "sum" } });
      await up({ sessionUpdate: "available_commands_update", availableCommands: V2_COMMANDS });
      await up({ sessionUpdate: "config_option_update", configOptions: v2ConfigOptions(s) });
      await up({ sessionUpdate: "_vendor_update", x: 1 } as v2.SessionUpdate);
      await up({ sessionUpdate: "agent_message_chunk", messageId: "m3", content: { type: "_widget", x: 1 } as unknown as v2.ContentBlock });
      return idle(null);
    default: {
      const echo = word === "echo" ? rest.join(" ") : text;
      await say(echo);
      return idle("end_turn");
    }
  }
}

/* ======================= v1 ======================= */

interface V1Session {
  id: string;
  cwd: string;
  mode: string;
  history: acp.SessionUpdate[];
  cancel?: () => void;
  pending: AbortController[];
}

function fakeV1(o: FakeOptions, stats: FakeStats, shared: { authed: boolean }) {
  const sessions = new Map<string, V1Session>();
  let n = 0;
  const get = (id: string) => {
    const s = sessions.get(id);
    if (!s) throw acp.RequestError.sessionNotFound(id);
    return s;
  };
  const modes = (s: V1Session) => ({
    currentModeId: s.mode,
    availableModes: [
      { id: "ask", name: "Ask" },
      { id: "code", name: "Code" },
    ],
  });
  const app = acp
    .agent({ name: "fake-v1" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: "fake", version: "1.0.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        mcpCapabilities: { http: true },
        sessionCapabilities: { list: {}, close: {}, title: {}, additionalDirectories: {} },
        auth: { status: {}, logout: {} },
      },
      authMethods: [{ id: "login", name: "Log in" }],
      _meta: o.steering === false ? {} : { steering: { supported: true } },
    }))
    .onRequest(acp.methods.agent.authenticate, () => {
      shared.authed = true;
      return {};
    })
    .onRequest(acp.methods.agent.logout, () => {
      shared.authed = !o.authRequired;
      return {};
    })
    .onRequest(acp.methods.agent.auth.status, () => ({ state: shared.authed ? "authenticated" : "unauthenticated" }))
    .onRequest(acp.methods.agent.session.new, (ctx) => {
      stats.setups.push(ctx.params as Record<string, unknown>);
      if (!shared.authed) {
        stats.failedSessionNew++;
        throw acp.RequestError.authRequired();
      }
      const s: V1Session = { id: `v1s${++n}`, cwd: ctx.params.cwd, mode: "ask", history: [], pending: [] };
      sessions.set(s.id, s);
      setTimeout(() => {
        void ctx.client.notify(acp.methods.client.session.update, {
          sessionId: s.id,
          update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan", description: "Make a plan", input: { hint: "goal" } }] },
        });
      }, 0);
      return {
        sessionId: s.id,
        modes: modes(s),
        configOptions: [{ type: "select", id: "model", name: "Model", category: "model", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] }],
      } as acp.NewSessionResponse;
    })
    .onRequest(acp.methods.agent.session.load, async (ctx) => {
      const s = get(ctx.params.sessionId);
      for (const u of s.history) await ctx.client.notify(acp.methods.client.session.update, { sessionId: s.id, update: u });
      return { modes: modes(s) };
    })
    .onRequest(acp.methods.agent.session.list, () => ({ sessions: [...sessions.values()].map((s) => ({ sessionId: s.id, cwd: s.cwd })) }))
    .onRequest(acp.methods.agent.session.close, (ctx) => {
      get(ctx.params.sessionId);
      sessions.delete(ctx.params.sessionId);
      return {};
    })
    .onRequest(acp.methods.agent.session.setTitle, (ctx) => ({ title: ctx.params.title }))
    .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
      const s = get(ctx.params.sessionId);
      s.mode = ctx.params.modeId;
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: s.id,
        update: { sessionUpdate: "current_mode_update", currentModeId: s.mode },
      });
      return {};
    })
    .onNotification(acp.methods.agent.session.cancel, (ctx) => {
      const s = sessions.get(ctx.params.sessionId);
      for (const p of s?.pending ?? []) p.abort();
      s?.cancel?.();
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const s = get(ctx.params.sessionId);
      const text = textOf(ctx.params.prompt as Block[]);
      stats.prompts.push({ sessionId: s.id, text });
      const up = (u: acp.SessionUpdate) => {
        s.history.push(u);
        return ctx.client.notify(acp.methods.client.session.update, { sessionId: s.id, update: u });
      };
      return runV1Turn(s, text, up, ctx.client, stats);
    });
  app.onRequest("_session/steering", (p: unknown) => p as { sessionId: string; prompt: Block[] }, (ctx) => {
    stats.steered.push(textOf(ctx.params.prompt));
    return {};
  });
  return app;
}

async function runV1Turn(
  s: V1Session,
  text: string,
  up: (u: acp.SessionUpdate) => Promise<void>,
  client: acp.AgentContext,
  stats: FakeStats,
): Promise<acp.PromptResponse> {
  const [word, ...rest] = text.trim().split(/\s+/);
  const say = (t: string) => up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
  switch (word) {
    case "wait_for_cancel":
      await new Promise<void>((r) => (s.cancel = r));
      return { stopReason: "cancelled" };
    case "fail":
      throw acp.RequestError.internalError({ detail: "boom" }, "model overloaded");
    case "plan":
      await up({ sessionUpdate: "plan", entries: [{ content: "one", priority: "high", status: "pending" }] });
      await up({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "pm", content: "# Plan", path: "/w/PLAN.md" } });
      return { stopReason: "end_turn" };
    case "tool_calls":
      await up({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit a.ts", kind: "edit", status: "pending", locations: [{ path: "/w/a.ts", line: 3 }] });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "diff", path: "/w/a.ts", oldText: "x", newText: "y" }] });
      return { stopReason: "end_turn" };
    case "thoughts":
      await up({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
      await say("one ");
      await say("two");
      await up({ sessionUpdate: "tool_call", toolCallId: "t9", title: "Read", kind: "read" });
      await say("three");
      return { stopReason: "end_turn" };
    case "permission": {
      const ac = new AbortController();
      s.pending.push(ac);
      const r = await client
        .request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: s.id,
            toolCall: { toolCallId: "t1", title: "Write a.txt", kind: "edit" },
            options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
          },
          { cancellationSignal: ac.signal, stopWaitingOnCancel: true },
        )
        .catch(() => ({ outcome: { outcome: "cancelled" } }) as acp.RequestPermissionResponse);
      await say(`permission:${r.outcome.outcome}`);
      return { stopReason: "end_turn" };
    }
    case "callbacks": {
      const file = rest[0];
      const read = await client.request(acp.methods.client.fs.readTextFile, { sessionId: s.id, path: file });
      await client.request(acp.methods.client.fs.writeTextFile, { sessionId: s.id, path: file, content: read.content + "!" });
      stats.writes.push({ path: file, content: read.content + "!" });
      const term = await client.request(acp.methods.client.terminal.create, {
        sessionId: s.id,
        command: process.execPath,
        args: ["-e", "process.stdout.write('t\\u00e9rm')"],
        cwd: s.cwd,
      });
      const exit = await client.request(acp.methods.client.terminal.waitForExit, { sessionId: s.id, terminalId: term.terminalId });
      const out = await client.request(acp.methods.client.terminal.output, { sessionId: s.id, terminalId: term.terminalId });
      await client.request(acp.methods.client.terminal.release, { sessionId: s.id, terminalId: term.terminalId });
      await say(`read:${read.content} exit:${exit.exitCode} out:${out.output}`);
      return { stopReason: "end_turn" };
    }
    case "hang": {
      // A stuck agent: the event loop is blocked, so stdin is no longer read.
      const until = Date.now() + 60_000;
      while (Date.now() < until) {
        /* busy */
      }
      return { stopReason: "end_turn" };
    }
    case "spawn_and_wait": {
      // A long client terminal the turn never waits out; cancel must kill it.
      await client.request(acp.methods.client.terminal.create, {
        sessionId: s.id,
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 60000)"],
        cwd: s.cwd,
      });
      await new Promise<void>((r) => (s.cancel = r));
      return { stopReason: "cancelled" };
    }
    default:
      await say(word === "echo" ? rest.join(" ") : text);
      return { stopReason: "end_turn" };
  }
}
