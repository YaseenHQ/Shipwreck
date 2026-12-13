/*
 * What a chat view shows, folded from the messages the host posts to it.
 *
 * Characterization tests assert on this model and on the agent wire log,
 * never on host internals. It folds the view contract (`init`,
 * `state.patch`, `tx.*`, `result`) the way the webview store does, reduced
 * to what the screen shows.
 */
import type { Entry, HostMsg, HostState, Part, TxOp } from "../../../src/protocol";

type ConnectionStatus = HostState["connection"]["status"];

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
  /** Prompt submissions by requestId: accepted (sent or queued) or rejected. */
  acks: Record<string, { ok: boolean; reason?: string; queued?: boolean }>;
  /** Messages that carried the whole state: one per join, ideally. */
  fullStates: number;
  /** The thread the view is bound to, as the last init or reset said. */
  boundThreadId?: string;
  /** The bound thread's local prompt queue. */
  queue: { text: string; state: string }[];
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
  queue: [],
});

const textOf = (parts: readonly Part[]): string =>
  parts.map((p) => (p.type === "text" ? p.text : p.type === "resource_link" ? `[${p.name}]` : "")).join("");

function toScreenEntry(e: Entry): ScreenEntry {
  switch (e.kind) {
    case "user_message":
      return { key: e.key, kind: "user", text: textOf(e.parts) };
    case "agent_message":
      return { key: e.key, kind: "agent", text: textOf(e.parts) };
    case "agent_thought":
      return { key: e.key, kind: "thought", text: textOf(e.parts) };
    case "tool_call":
      return { key: e.key, kind: "tool", title: e.title, status: e.status };
    case "permission":
      return {
        key: e.key,
        kind: "permission",
        title: e.title,
        state: !e.outcome ? "pending" : e.outcome.outcome,
        options: e.options.map((o) => ({ optionId: o.optionId, name: o.name })),
        selected: e.outcome?.outcome === "selected" ? e.outcome.optionId : undefined,
      };
    case "handoff":
      return { key: e.key, kind: "handoff", toAgentId: e.toAgentId, fromAgents: e.fromAgents };
    case "marker":
    case "notice":
      return { key: e.key, kind: "notice", text: e.text };
    default:
      return { key: e.key, kind: "other", type: e.kind };
  }
}

/** Entries the view holds, by thread; the screen shows the bound thread's. */
export class ViewModel {
  readonly screen: Screen = emptyScreen();
  private entries: Entry[] = [];

  apply(m: HostMsg): void {
    const s = this.screen;
    switch (m.type) {
      case "init":
        for (const k of Object.keys(m.state) as (keyof HostState)[]) this.slice(k, m.state[k]);
        s.boundThreadId = m.tx?.threadId;
        this.entries = m.tx ? [...m.tx.entries] : [];
        s.fullStates++;
        break;
      case "state.patch":
        this.slice(m.slice, m.value);
        break;
      case "tx.reset":
        s.boundThreadId = m.threadId;
        this.entries = [...m.entries];
        s.fullStates++;
        break;
      case "tx.ops":
        if (m.threadId !== s.boundThreadId) return;
        for (const op of m.ops) this.op(op);
        break;
      case "result":
        s.acks[m.requestId] = m.ok
          ? { ok: true, ...((m.data as { queued?: string } | undefined)?.queued ? { queued: true } : {}) }
          : { ok: false, reason: m.error };
        return;
      default:
        return;
    }
    s.transcript = this.entries.map(toScreenEntry);
  }

  private slice<K extends keyof HostState>(k: K, v: HostState[K]): void {
    const s = this.screen;
    switch (k) {
      case "connection": {
        const c = v as HostState["connection"];
        s.connection = { status: c.status, ...(c.detail ? { detail: c.detail } : {}) };
        s.authMethods = c.authMethods.map((a) => ({ id: a.methodId, name: a.name }));
        break;
      }
      case "agents": {
        const a = v as HostState["agents"];
        s.activeAgentId = a.activeAgentId;
        s.pendingAgentId = a.pendingAgentId;
        break;
      }
      case "threads": {
        const t = v as HostState["threads"];
        s.threads = t.list.map((x) => ({ id: x.id, title: x.title, agents: [...x.agents] }));
        s.activeThreadId = t.activeThreadId;
        break;
      }
      case "queue":
        s.queue = (v as HostState["queue"]).map((q) => ({ text: q.text, state: q.state }));
        break;
      case "session": {
        const x = v as HostState["session"];
        s.session = x ? { sessionId: x.sessionId, agentId: x.agentId, busy: x.state === "running" || x.state === "requires_action" } : null;
        break;
      }
      default:
        break;
    }
  }

  private op(op: TxOp): void {
    const i = "key" in op ? this.entries.findIndex((e) => e.key === op.key) : -1;
    switch (op.op) {
      case "upsert": {
        const j = this.entries.findIndex((e) => e.key === op.entry.key);
        if (j >= 0) this.entries[j] = op.entry;
        else this.entries.push(op.entry);
        break;
      }
      case "append": {
        const e = this.entries[i];
        if (!e || !("parts" in e)) break;
        const parts = [...e.parts];
        const p = parts[op.part];
        parts[op.part] = p && p.type === "text" ? { ...p, text: p.text + op.text } : { type: "text", text: op.text };
        this.entries[i] = { ...e, parts } as Entry;
        break;
      }
      case "push": {
        const e = this.entries[i];
        if (!e) break;
        if (op.field === "parts" && "parts" in e) this.entries[i] = { ...e, parts: [...e.parts, op.item] } as Entry;
        else if (op.field === "content" && e.kind === "tool_call") this.entries[i] = { ...e, content: [...e.content, op.item] } as Entry;
        break;
      }
      case "patch":
        if (i >= 0) this.entries[i] = { ...this.entries[i], ...op.fields } as Entry;
        break;
      case "remove":
        if (i >= 0) this.entries.splice(i, 1);
        break;
    }
  }
}
