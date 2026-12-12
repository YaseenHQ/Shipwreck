/**
 * ACP v1 `session/update` upgraded into the v2-shaped domain model.
 *
 * - v1 chunks may have no messageId: consecutive chunks of one kind form one
 *   message, and any other update ends it (the next chunk starts a new one).
 * - `tool_call` creates, `tool_call_update` patches.
 * - The legacy `plan` update (no id) becomes plan `plan`; `plan_update`
 *   reads `entries` (items) and `content`/`path` (markdown).
 * - Session modes become a `mode` config option, so the UI has one model.
 */
import type { ConfigOption, DomainEvent, MsgKind } from "../../protocol";
import { commandsIn, configOptionsIn, contentIn, contentListIn, planItemsIn } from "../convert";
import { subagentIn, toolPatchIn, V2Events } from "../v2/events";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Config id of the option standing in for v1 session modes. */
export const V1_MODE_CONFIG_ID = "_shipwreck_mode";

const CHUNK: Record<string, MsgKind> = { user_message_chunk: "user", agent_message_chunk: "agent", agent_thought_chunk: "thought" };

export interface V1Modes {
  currentModeId: string;
  availableModes: { id: string; name: string; description?: string | null }[];
}

interface SessionState {
  /** The synthesized message being streamed, per kind. */
  open: Partial<Record<MsgKind, string>>;
  modes?: V1Modes;
  options: ConfigOption[];
}

export class V1Upgrader {
  private readonly sessions = new Map<string, SessionState>();
  private seq = 0;
  /** Updates v1 shares with v2 (subagents, notices, compaction, usage…) map the same way. */
  private readonly common = new V2Events();

  constructor(private readonly newId: () => string = () => `v1m-${++this.seq}`) {}

  private state(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) this.sessions.set(sessionId, (s = { open: {}, options: [] }));
    return s;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** A new turn starts: streamed messages from before never continue into it. */
  breakMessages(sessionId: string): void {
    this.state(sessionId).open = {};
  }

  /** Setup responses replace the option list; modes become one more option. */
  setup(sessionId: string, configOptions: unknown, modes: unknown): ConfigOption[] {
    const s = this.state(sessionId);
    s.modes = isModes(modes) ? modes : s.modes;
    s.options = configOptionsIn(configOptions);
    return this.options(s);
  }

  options(s: SessionState): ConfigOption[] {
    if (!s.modes || s.options.some((o) => o.category === "mode")) return s.options;
    const modeOption: ConfigOption = {
      configId: V1_MODE_CONFIG_ID,
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: s.modes.currentModeId,
      options: s.modes.availableModes.map((m) => ({ value: m.id, name: m.name, description: m.description ?? null })),
    };
    return [modeOption, ...s.options];
  }

  /** After `session/set_mode` succeeded. */
  modeSet(sessionId: string, modeId: string): ConfigOption[] {
    const s = this.state(sessionId);
    if (s.modes) s.modes = { ...s.modes, currentModeId: modeId };
    return this.options(s);
  }

  /** After `session/set_config_option` returned the full list. */
  optionsSet(sessionId: string, configOptions: unknown): ConfigOption[] {
    const s = this.state(sessionId);
    s.options = configOptionsIn(configOptions);
    return this.options(s);
  }

  map(sessionId: string, raw: unknown): DomainEvent[] {
    if (!isObj(raw) || typeof raw.sessionUpdate !== "string") return [];
    const u = raw;
    const kind = u.sessionUpdate as string;
    const s = this.state(sessionId);
    if (kind in CHUNK) {
      const k = CHUNK[kind];
      let messageId = typeof u.messageId === "string" && u.messageId ? u.messageId : undefined;
      if (!messageId) {
        // Without ids, a chunk of another kind ends the open messages of every other kind.
        for (const other of Object.keys(s.open) as MsgKind[]) if (other !== k) delete s.open[other];
        messageId = s.open[k] ??= this.newId();
      }
      return [{ t: "message.chunk", sessionId, kind: k, messageId, block: contentIn(u.content) }];
    }
    // Any other update ends the synthesized messages.
    s.open = {};
    switch (kind) {
      case "tool_call": {
        const patch = toolPatchIn(u);
        patch.title ??= "";
        patch.status ??= "pending";
        patch.content ??= [];
        patch.locations ??= [];
        return [{ t: "tool.upsert", sessionId, toolCallId: String(u.toolCallId ?? ""), patch: { canCancel: false, ...patch } }];
      }
      case "tool_call_update":
        return [{ t: "tool.upsert", sessionId, toolCallId: String(u.toolCallId ?? ""), patch: toolPatchIn(u) }];
      case "plan":
        return [{ t: "plan.upsert", sessionId, planId: "plan", body: { type: "items", items: planItemsIn(u.entries) } }];
      case "current_mode_update": {
        if (typeof u.currentModeId !== "string" || !s.modes) return [];
        s.modes = { ...s.modes, currentModeId: u.currentModeId };
        return [{ t: "config", sessionId, options: this.options(s) }];
      }
      case "config_option_update":
        s.options = configOptionsIn(u.configOptions);
        return [{ t: "config", sessionId, options: this.options(s) }];
      case "available_commands_update":
        return [{ t: "commands", sessionId, commands: commandsIn(u.availableCommands, 1) }];
      case "subagent_update":
        return [subagentIn(sessionId, u)];
      case "session_message": {
        const e: DomainEvent & { t: "session.message" } = { t: "session.message", sessionId, messageId: String(u.messageId ?? "") };
        if ("senderSessionId" in u) e.from = typeof u.senderSessionId === "string" ? u.senderSessionId : null;
        if ("recipientSessionId" in u) e.to = typeof u.recipientSessionId === "string" ? u.recipientSessionId : null;
        if ("content" in u) e.content = u.content === null ? null : contentListIn(u.content);
        return [e];
      }
      case "plan_update":
      case "plan_removed":
      case "session_info_update":
      case "usage_update":
      case "notice":
      case "compaction_update":
      case "compaction_summary_chunk":
      case "session_message_chunk":
        return this.common.map(sessionId, u);
      default:
        return [];
    }
  }
}

function isModes(v: unknown): v is V1Modes {
  return isObj(v) && typeof v.currentModeId === "string" && Array.isArray(v.availableModes);
}
