/*
 * What a chat view shows, folded from the messages the host posts to it.
 *
 * Characterization tests assert on this model and on the agent wire log,
 * never on host internals. It is protocol-neutral on purpose: the 0.1.x
 * messages fold in through `applyLegacy`; the 0.2.0 view contract gets its
 * own fold in Phase C and the tests stay as they are.
 */
import type { ChatEntry, ConnectionStatus, HostMessage, Part } from "../../../src/types";

export type ScreenEntry =
  | { key: string; kind: "user" | "agent" | "thought"; text: string }
  | { key: string; kind: "tool"; title: string; status?: string }
  | {
      key: string;
      kind: "permission";
      title: string;
      state: "pending" | "selected" | "cancelled";
      options: { optionId: string; name: string }[];
      selected?: string;
    }
  | { key: string; kind: "handoff"; toAgentId: string; fromAgents: string[] }
  | { key: string; kind: "notice"; text: string }
  | { key: string; kind: "other"; type: string };

export interface Screen {
  activeAgentId: string | null;
  connection: { status: ConnectionStatus; detail?: string };
  /** Agent picked to continue the open thread. */
  pendingAgentId?: string;
  session: { sessionId: string; agentId: string; busy: boolean } | null;
  transcript: ScreenEntry[];
  threads: { id: string; title: string; agents: string[] }[];
  activeThreadId?: string;
  authMethods: { id: string; name: string }[];
  /** Prompt submissions by requestId. */
  acks: Record<string, { ok: boolean; reason?: string }>;
  /** Snapshots that carried the whole state: one per join, ideally. */
  fullStates: number;
}

export const emptyScreen = (): Screen => ({
  activeAgentId: null,
  connection: { status: "disconnected" },
  session: null,
  transcript: [],
  threads: [],
  authMethods: [],
  acks: {},
  fullStates: 0,
});

const textOf = (parts: Part[]): string =>
  parts.map((p) => (p.type === "text" ? p.text : p.type === "resource_link" ? `[${p.name}]` : "")).join("");

function toScreenEntry(e: ChatEntry): ScreenEntry {
  switch (e.kind) {
    case "user":
    case "agent":
    case "thought":
      return { key: e.id, kind: e.kind, text: textOf(e.parts) };
    case "tool":
      return { key: e.id, kind: "tool", title: e.tool.title ?? "", status: e.tool.status };
    case "permission":
      return {
        key: e.id,
        kind: "permission",
        title: e.toolCall.title ?? "",
        state: e.state,
        options: e.options.map((o) => ({ optionId: o.optionId, name: o.name })),
        selected: e.selectedOptionId,
      };
    case "handoff":
      return { key: e.id, kind: "handoff", toAgentId: e.toAgentId, fromAgents: e.fromAgents };
    case "marker":
      return { key: e.id, kind: "notice", text: e.text };
    case "notice":
      return { key: e.id, kind: "notice", text: e.title };
    default:
      return { key: e.id, kind: "other", type: e.kind };
  }
}

/** The 0.1.x webview store's reducer, reduced to what the screen shows. */
export function applyLegacy(s: Screen, m: HostMessage): void {
  switch (m.type) {
    case "snapshot": {
      const p = m.payload;
      s.activeAgentId = p.activeAgentId;
      s.connection = { ...p.connection };
      s.pendingAgentId = p.pendingAgentId;
      s.session = p.session ? { sessionId: p.session.sessionId, agentId: p.session.agentId, busy: p.session.busy } : null;
      if (p.entries) {
        s.transcript = p.entries.map(toScreenEntry);
        s.fullStates++;
      }
      s.threads = p.threads.map((t) => ({ id: t.id, title: t.title, agents: [...t.agents] }));
      s.activeThreadId = p.activeThreadId;
      s.authMethods = (p.authMethods ?? []).map((a) => ({ id: a.id, name: a.name }));
      break;
    }
    case "session":
      s.session = m.session ? { sessionId: m.session.sessionId, agentId: m.session.agentId, busy: m.session.busy } : null;
      break;
    case "entryUpsert": {
      const next = toScreenEntry(m.entry);
      const i = s.transcript.findIndex((e) => e.key === next.key);
      if (i >= 0) s.transcript[i] = next;
      else s.transcript.push(next);
      break;
    }
    case "entriesReplace":
      s.transcript = m.entries.map(toScreenEntry);
      break;
    case "entryAppend": {
      const e = s.transcript.find((x) => x.key === m.entryId);
      // The legacy store appends to text parts; the screen keeps one text per message.
      if (e && (e.kind === "agent" || e.kind === "thought" || e.kind === "user")) e.text += m.text;
      break;
    }
    case "threads":
      s.threads = m.threads.map((t) => ({ id: t.id, title: t.title, agents: [...t.agents] }));
      if (m.activeThreadId !== undefined) s.activeThreadId = m.activeThreadId;
      break;
    case "busy":
      if (s.session?.sessionId === m.sessionId) s.session.busy = m.busy;
      break;
    case "connection":
      s.connection = { status: m.status, detail: m.detail };
      break;
    case "agents":
      if (m.activeAgentId !== undefined) s.activeAgentId = m.activeAgentId;
      break;
    case "promptAccepted":
      s.acks[m.requestId] = { ok: true };
      break;
    case "promptRejected":
      s.acks[m.requestId] = { ok: false, reason: m.reason };
      break;
    default:
      break;
  }
}
