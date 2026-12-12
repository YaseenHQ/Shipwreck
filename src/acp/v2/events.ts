/**
 * ACP v2 `session/update` to DomainEvents. v2 is the model the domain is
 * shaped after, so this is almost a pass-through: fields keep their
 * omitted/null/value meaning, chunks stay chunks, structured diffs stay
 * whole, terminal bytes are decoded, and unknown update kinds are dropped.
 */
import type {
  BackgroundItem,
  DomainEvent,
  MsgKind,
  Patch,
  SessionState,
  SubagentFields,
  TerminalFields,
  ToolCallFields,
} from "../../protocol";
import {
  commandsIn,
  configOptionsIn,
  contentIn,
  contentListIn,
  locationsIn,
  planItemsIn,
  statusIn,
  toolContentIn,
} from "../convert";
import { TerminalDecoder } from "../decode";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o: Obj, k: string) => Object.prototype.hasOwnProperty.call(o, k);

const STATES = new Set<SessionState>(["idle", "running", "requires_action", "unknown"]);
const MESSAGE: Record<string, MsgKind> = { user_message: "user", agent_message: "agent", agent_thought: "thought" };
const CHUNK: Record<string, MsgKind> = { user_message_chunk: "user", agent_message_chunk: "agent", agent_thought_chunk: "thought" };

/** Map a v2 `state_update` (also used inside `subagent_update`). Extension states count as `unknown`. */
export function stateIn(raw: Obj, sessionId: string): Extract<DomainEvent, { t: "state" }> {
  const state = STATES.has(raw.state as SessionState) ? (raw.state as SessionState) : "unknown";
  const e: Extract<DomainEvent, { t: "state" }> = { t: "state", sessionId, state };
  if (state === "idle") e.stopReason = typeof raw.stopReason === "string" ? raw.stopReason : null;
  if (isObj(raw.error)) {
    const err = raw.error;
    // `data` is kept verbatim for the error surface (additive to the contract).
    e.error = Object.assign(
      { message: typeof err.message === "string" ? err.message : "The agent reported an error" },
      typeof err.code === "number" ? { code: err.code } : {},
      "data" in err ? { data: err.data } : {},
    );
  }
  if (Array.isArray(raw.background)) e.background = backgroundIn(raw.background);
  return e;
}

function backgroundIn(list: unknown[]): BackgroundItem[] {
  const out: BackgroundItem[] = [];
  for (const b of list.filter(isObj)) {
    if (b.type === "terminal" && typeof b.terminalId === "string") out.push({ type: "terminal", terminalId: b.terminalId });
    else if (b.type === "tool_call" && typeof b.toolCallId === "string") out.push({ type: "tool_call", toolCallId: b.toolCallId });
    else if (b.type === "subagent" && typeof b.sessionId === "string") out.push({ type: "subagent", sessionId: b.sessionId });
  }
  return out;
}

/** A tool call update as a patch: only the fields present on the wire. */
export function toolPatchIn(u: Obj): Patch<ToolCallFields> {
  const p: Patch<ToolCallFields> = {};
  if (has(u, "name")) p.name = typeof u.name === "string" ? u.name : null;
  if (has(u, "title")) p.title = typeof u.title === "string" ? u.title : null;
  if (has(u, "kind")) p.kind = typeof u.kind === "string" ? u.kind : null;
  if (has(u, "status")) p.status = u.status === null ? null : statusIn(u.status);
  if (has(u, "content")) p.content = Array.isArray(u.content) ? u.content.map(toolContentIn) : null;
  if (has(u, "locations")) p.locations = Array.isArray(u.locations) ? locationsIn(u.locations) : null;
  if (has(u, "rawInput")) p.rawInput = u.rawInput;
  if (has(u, "rawOutput")) p.rawOutput = u.rawOutput;
  if (has(u, "capabilities")) p.canCancel = isObj(u.capabilities) && isObj(u.capabilities.cancel);
  if (has(u, "_meta")) p.meta = isObj(u._meta) ? u._meta : null;
  return p;
}

export class V2Events {
  private readonly decoders = new Map<string, TerminalDecoder>();
  private notices = 0;

  private decoder(sessionId: string, terminalId: string): TerminalDecoder {
    const key = `${sessionId}\u0000${terminalId}`;
    let d = this.decoders.get(key);
    if (!d) this.decoders.set(key, (d = new TerminalDecoder()));
    return d;
  }

  /** Forget a closed session's terminal decoders. */
  forget(sessionId: string): void {
    for (const k of this.decoders.keys()) if (k.startsWith(`${sessionId}\u0000`)) this.decoders.delete(k);
  }

  map(sessionId: string, raw: unknown): DomainEvent[] {
    if (!isObj(raw)) return [];
    const u = raw;
    const kind = u.sessionUpdate;
    if (typeof kind !== "string") return [];
    if (kind in CHUNK) {
      return [{ t: "message.chunk", sessionId, kind: CHUNK[kind], messageId: String(u.messageId ?? ""), block: contentIn(u.content) }];
    }
    if (kind in MESSAGE) {
      const e: DomainEvent = { t: "message.upsert", sessionId, kind: MESSAGE[kind], messageId: String(u.messageId ?? "") };
      if (has(u, "content")) e.content = u.content === null ? null : contentListIn(u.content);
      return [e];
    }
    switch (kind) {
      case "state_update":
        return [stateIn(u, sessionId)];
      case "tool_call_update":
        return [{ t: "tool.upsert", sessionId, toolCallId: String(u.toolCallId ?? ""), patch: toolPatchIn(u) }];
      case "tool_call_content_chunk":
        return [{ t: "tool.content", sessionId, toolCallId: String(u.toolCallId ?? ""), item: toolContentIn(u.content) }];
      case "terminal_update": {
        const terminalId = String(u.terminalId ?? "");
        const patch: Patch<TerminalFields> = {};
        if (has(u, "command")) patch.command = typeof u.command === "string" ? u.command : null;
        if (has(u, "cwd")) patch.cwd = typeof u.cwd === "string" ? u.cwd : null;
        if (has(u, "size")) {
          const s = u.size;
          patch.size = isObj(s) && typeof s.cols === "number" && typeof s.rows === "number" ? { cols: s.cols, rows: s.rows } : null;
        }
        if (has(u, "exitStatus")) {
          const x = u.exitStatus;
          patch.exitStatus = isObj(x)
            ? { exitCode: typeof x.exitCode === "number" ? x.exitCode : null, signal: typeof x.signal === "string" ? x.signal : null }
            : null;
        }
        if (has(u, "capabilities")) patch.canCancel = isObj(u.capabilities) && isObj(u.capabilities.cancel);
        const e: DomainEvent = { t: "terminal.update", sessionId, terminalId, patch };
        const d = this.decoder(sessionId, terminalId);
        if (has(u, "output")) {
          e.output = isObj(u.output) && typeof u.output.data === "string" ? d.snapshot(u.output.data) : (d.reset(), "");
        } else if (isObj(patch.exitStatus)) {
          // The terminal ended: release a sequence held back at the very end.
          const tail = d.flush();
          if (tail) return [{ t: "terminal.chunk", sessionId, terminalId, text: tail }, e];
        }
        return [e];
      }
      case "terminal_output_chunk": {
        const terminalId = String(u.terminalId ?? "");
        const text = this.decoder(sessionId, terminalId).chunk(typeof u.data === "string" ? u.data : "");
        return text ? [{ t: "terminal.chunk", sessionId, terminalId, text }] : [];
      }
      case "plan_update": {
        const p = isObj(u.plan) ? u.plan : {};
        const planId = String(p.planId ?? "");
        if (p.type === "items") return [{ t: "plan.upsert", sessionId, planId, body: { type: "items", items: planItemsIn(p.entries) } }];
        if (p.type === "markdown") {
          return [
            {
              t: "plan.upsert",
              sessionId,
              planId,
              body: { type: "markdown", markdown: typeof p.content === "string" ? p.content : "", path: typeof p.path === "string" ? p.path : null },
            },
          ];
        }
        // An unknown plan type still replaces the plan with that id; there is nothing left to show.
        return [{ t: "plan.remove", sessionId, planId }];
      }
      case "plan_removed":
        return [{ t: "plan.remove", sessionId, planId: String(u.planId ?? "") }];
      case "available_commands_update":
        return [{ t: "commands", sessionId, commands: commandsIn(u.availableCommands, 2) }];
      case "config_option_update":
        return [{ t: "config", sessionId, options: configOptionsIn(u.configOptions) }];
      case "session_info_update": {
        const e: DomainEvent = { t: "info", sessionId };
        if (has(u, "title")) e.title = typeof u.title === "string" ? u.title : null;
        if (has(u, "updatedAt")) e.updatedAt = typeof u.updatedAt === "string" ? u.updatedAt : null;
        return [e];
      }
      case "usage_update": {
        const patch: DomainEvent & { t: "usage" } = { t: "usage", sessionId, patch: {} };
        if (has(u, "used")) patch.patch.used = typeof u.used === "number" ? u.used : null;
        if (has(u, "size")) patch.patch.size = typeof u.size === "number" ? u.size : null;
        if (has(u, "cost")) {
          const c = u.cost;
          patch.patch.cost = isObj(c) && typeof c.amount === "number" ? { amount: c.amount, currency: String(c.currency ?? "") } : null;
        }
        return [patch];
      }
      case "notice": {
        const level = u.severity === "warning" || u.severity === "error" ? u.severity : "info";
        return [
          {
            t: "notice",
            sessionId,
            id: `notice-${++this.notices}`,
            level,
            text: typeof u.title === "string" ? u.title : "",
            description: typeof u.description === "string" ? u.description : null,
          },
        ];
      }
      case "compaction_update": {
        const e: DomainEvent & { t: "compaction" } = { t: "compaction", sessionId, compactionId: String(u.compactionId ?? ""), patch: {} };
        if (has(u, "status")) e.patch.status = typeof u.status === "string" ? u.status : null;
        if (has(u, "summary")) e.patch.summary = u.summary === null ? null : contentListIn(u.summary);
        if (has(u, "error")) e.patch.error = typeof u.error === "string" ? u.error : null;
        return [e];
      }
      case "compaction_summary_chunk":
        return [{ t: "compaction.chunk", sessionId, compactionId: String(u.compactionId ?? ""), block: contentIn(u.content) }];
      case "replay_complete":
        return [{ t: "replay.complete", sessionId }];
      case "subagent_update":
        return [subagentIn(sessionId, u)];
      case "session_message": {
        const e: DomainEvent & { t: "session.message" } = { t: "session.message", sessionId, messageId: String(u.messageId ?? "") };
        if (has(u, "senderSessionId")) e.from = typeof u.senderSessionId === "string" ? u.senderSessionId : null;
        if (has(u, "recipientSessionId")) e.to = typeof u.recipientSessionId === "string" ? u.recipientSessionId : null;
        if (has(u, "content")) e.content = u.content === null ? null : contentListIn(u.content);
        return [e];
      }
      case "session_message_chunk":
        return [{ t: "session.chunk", sessionId, messageId: String(u.messageId ?? ""), block: contentIn(u.content) }];
      default:
        // Unknown and extension update kinds are dropped silently.
        return [];
    }
  }
}

/** `subagent_update` (v1 and v2): register or patch a child session. */
export function subagentIn(parentSessionId: string, u: Obj): DomainEvent {
  const patch: Patch<SubagentFields> = {};
  if (has(u, "title")) patch.title = typeof u.title === "string" ? u.title : null;
  if (has(u, "description")) patch.description = typeof u.description === "string" ? u.description : null;
  if (has(u, "cwd")) patch.cwd = typeof u.cwd === "string" ? u.cwd : null;
  if (has(u, "capabilities")) patch.canCancel = isObj(u.capabilities) && isObj(u.capabilities.cancel);
  if (has(u, "state")) {
    if (isObj(u.state)) {
      const s = stateIn(u.state, "");
      patch.state = s.state;
      if (s.state === "idle") patch.stopReason = s.stopReason ?? null;
    } else patch.state = null;
  }
  return { t: "subagent", parentSessionId, childSessionId: String(u.sessionId ?? ""), patch };
}
