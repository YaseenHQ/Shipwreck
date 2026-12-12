import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { LaunchSpec as InstallerLaunchSpec } from "../../src/installer";
import type {
  AgentClient,
  AnyHostMsg,
  AgentLauncher,
  BackgroundItem,
  Clock,
  ContentBlock,
  DomainEvent,
  Entry,
  HostMsg,
  HostState,
  LaunchSpec,
  Patch,
  SessionState,
  SliceName,
  ToolCallFields,
  ToolStatus,
  TxOp,
  ViewMsg,
} from "../../src/protocol";
import type { AgentDescriptor, HostMessage, WebviewMessage } from "../../src/types";
import { FakeClock } from "../helpers/fakeClock";

/* One sample per discriminant value: adding a variant without a sample fails to compile. */
type VariantOf<U, D extends keyof U, K> = U extends unknown ? (K extends U[D] ? U : never) : never;
type Samples<U, D extends keyof U> = { [K in U[D] & string]: VariantOf<U, D, K> };

const assertNever = (x: never): never => {
  throw new Error(`unhandled variant ${JSON.stringify(x)}`);
};

const text: ContentBlock = { type: "text", text: "hi" };

const events: Samples<DomainEvent, "t"> = {
  "message.upsert": { t: "message.upsert", sessionId: "s", kind: "agent", messageId: "m", content: null },
  "message.chunk": { t: "message.chunk", sessionId: "s", kind: "thought", messageId: "m", block: text },
  "tool.upsert": { t: "tool.upsert", sessionId: "s", toolCallId: "c", patch: { status: "paused", rawInput: null } },
  "tool.content": { t: "tool.content", sessionId: "s", toolCallId: "c", item: { type: "diff", changes: [{ operation: "move", path: "/b", oldPath: "/a" }] } },
  "terminal.update": { t: "terminal.update", sessionId: "s", terminalId: "t", patch: { cwd: "/w", canCancel: true }, output: "" },
  "terminal.chunk": { t: "terminal.chunk", sessionId: "s", terminalId: "t", text: "é" },
  state: { t: "state", sessionId: "s", state: "idle", stopReason: null, background: [] },
  "plan.upsert": { t: "plan.upsert", sessionId: "s", planId: "p", body: { type: "markdown", markdown: "# plan" } },
  "plan.remove": { t: "plan.remove", sessionId: "s", planId: "p" },
  subagent: { t: "subagent", parentSessionId: "s", childSessionId: "c1", patch: { state: "running", canCancel: false } },
  "session.message": { t: "session.message", sessionId: "s", messageId: "m", from: "s", to: "c1", content: [text] },
  "session.chunk": { t: "session.chunk", sessionId: "s", messageId: "m", block: text },
  config: { t: "config", sessionId: "s", options: [{ configId: "fast", name: "Fast", type: "boolean", currentValue: true }] },
  commands: { t: "commands", sessionId: "s", commands: [{ name: "init", description: "Initialize" }] },
  usage: { t: "usage", sessionId: "s", patch: { used: 10, cost: null } },
  info: { t: "info", sessionId: "s", title: "Title" },
  notice: { t: "notice", sessionId: "s", id: "n1", level: "warning", text: "Low quota" },
  compaction: { t: "compaction", sessionId: "s", compactionId: "k", patch: { status: "in_progress" } },
  "compaction.chunk": { t: "compaction.chunk", sessionId: "s", compactionId: "k", block: text },
  "replay.complete": { t: "replay.complete", sessionId: "s" },
  "elicitation.complete": { t: "elicitation.complete", elicitationId: "e" },
};

/* Exhaustive switches: a new variant without a case fails to compile. */
function routeEvent(e: DomainEvent): string {
  switch (e.t) {
    case "message.upsert":
    case "message.chunk":
      return `${e.kind}:${e.messageId}`;
    case "tool.upsert":
    case "tool.content":
      return `tool_call:${e.toolCallId}`;
    case "terminal.update":
    case "terminal.chunk":
      return `terminal:${e.terminalId}`;
    case "state":
      return `state:${e.state}`;
    case "plan.upsert":
    case "plan.remove":
      return `plan:${e.planId}`;
    case "subagent":
      return `subagent:${e.childSessionId}`;
    case "session.message":
    case "session.chunk":
      return `session_message:${e.messageId}`;
    case "config":
    case "commands":
    case "usage":
    case "info":
      return `session:${e.t}`;
    case "notice":
      return `notice:${e.id}`;
    case "compaction":
    case "compaction.chunk":
      return `compaction:${e.compactionId}`;
    case "replay.complete":
      return "replay";
    case "elicitation.complete":
      return `elicitation:${e.elicitationId}`;
    default:
      return assertNever(e);
  }
}

const base = { ts: 1 };
const entries: Samples<Entry, "kind"> = {
  user_message: { ...base, key: "user_message:u", kind: "user_message", messageId: "u", parts: [text], delivery: "inserted" },
  agent_message: { ...base, key: "agent_message:a", kind: "agent_message", messageId: "a", parts: [text] },
  agent_thought: { ...base, key: "agent_thought:a", kind: "agent_thought", messageId: "a", parts: [] },
  tool_call: { ...base, key: "tool_call:c", kind: "tool_call", toolCallId: "c", title: "Run", status: "cancelled", content: [{ type: "terminal", terminalId: "t" }], canCancel: false },
  plan: { ...base, key: "plan:p", kind: "plan", planId: "p", body: { type: "items", items: [{ content: "x", priority: "high", status: "pending" }] } },
  permission: { ...base, key: "permission:r", kind: "permission", requestId: "r", title: "Run npm test?", subject: { type: "command", command: "npm test", cwd: "/w" }, options: [{ optionId: "o", name: "Allow", kind: "allow_once" }], outcome: { outcome: "cancelled" } },
  elicitation: { ...base, key: "elicitation:e", kind: "elicitation", requestId: "e", mode: "url", message: "Sign in", url: "https://example.com", elicitationId: "x" },
  subagent: { ...base, key: "subagent:c1", kind: "subagent", childSessionId: "c1", state: "unknown", canCancel: false },
  session_message: { ...base, key: "session_message:m", kind: "session_message", messageId: "m", from: "s", to: "c1", parts: [text] },
  notice: { ...base, key: "notice:n1", kind: "notice", level: "info", text: "Compacted" },
  compaction: { ...base, key: "compaction:k", kind: "compaction", compactionId: "k", status: "completed" },
  changes: { ...base, key: "changes:t1", kind: "changes", turnId: "t1", files: [{ path: "/w/a.ts", operation: "modify", add: 1, del: 0, attribution: "session" }] },
  handoff: { ...base, key: "handoff:h", kind: "handoff", toAgentId: "b", fromAgents: ["a"], included: 3, omitted: 0, text: "summary" },
  marker: { ...base, key: "marker:m", kind: "marker", text: "Turn ended" },
};

function entryId(e: Entry): string {
  switch (e.kind) {
    case "user_message":
    case "agent_message":
    case "agent_thought":
    case "session_message":
      return e.messageId;
    case "tool_call":
      return e.toolCallId;
    case "plan":
      return e.planId;
    case "permission":
    case "elicitation":
      return e.requestId;
    case "subagent":
      return e.childSessionId;
    case "compaction":
      return e.compactionId;
    case "changes":
      return e.turnId;
    case "notice":
    case "handoff":
    case "marker":
      return e.key.slice(e.kind.length + 1);
    default:
      return assertNever(e);
  }
}

const ops: TxOp[] = [
  { op: "upsert", entry: entries.agent_message },
  { op: "append", key: "agent_message:a", part: 0, text: " there" },
  { op: "push", key: "agent_message:a", field: "parts", item: { type: "image", data: "", mimeType: "image/png" } },
  { op: "push", key: "tool_call:c", field: "content", item: { type: "diff", changes: [], stats: { add: 0, del: 0 } } },
  { op: "patch", key: "tool_call:c", fields: { status: "completed" } },
  { op: "remove", key: "marker:m" },
];

function applies(op: TxOp): string {
  switch (op.op) {
    case "upsert":
      return op.entry.key;
    case "append":
    case "push":
    case "patch":
    case "remove":
      return op.key;
    default:
      return assertNever(op);
  }
}

const state: HostState = {
  connection: { agentId: "a", status: "connected", protocol: 2, authMethods: [] },
  agents: { list: [], activeAgentId: "a" },
  threads: { list: [], scope: "workspace", importFromAgents: true, nativeSessions: [] },
  session: null,
  models: [],
  activity: [],
  workspace: null,
  prefs: { values: {}, showCost: false },
  caps: null,
  queue: [],
  background: null,
  editor: { enabled: true },
};

type NewViewMsg = Exclude<ViewMsg, WebviewMessage & { requestId?: string; threadId?: string }>;
const viewMsgs: Samples<NewViewMsg, "type"> = {
  hello: { type: "hello", protocol: 2, viewId: "v" },
  "tx.resync": { type: "tx.resync", threadId: "t", fromRev: 3 },
  "tx.page": { type: "tx.page", threadId: "t", beforeKey: "user_message:u", limit: 50 },
  "blob.get": { type: "blob.get", ref: { id: "0".repeat(64), bytes: 1 }, requestId: "r" },
  "queue.add": { type: "queue.add", threadId: "t", text: "next" },
  "queue.edit": { type: "queue.edit", threadId: "t", itemId: "q", text: "edited" },
  "queue.remove": { type: "queue.remove", threadId: "t", itemId: "q" },
  "queue.sendNow": { type: "queue.sendNow", threadId: "t", itemId: "q" },
  "tool.cancel": { type: "tool.cancel", threadId: "t", toolCallId: "c" },
  "terminal.cancel": { type: "terminal.cancel", threadId: "t", terminalId: "x" },
  "subagent.cancel": { type: "subagent.cancel", threadId: "t", childSessionId: "c" },
  "command.run": { type: "command.run", command: "shipwreck.authenticate" },
};

const hostMsgs: Samples<HostMsg, "type"> = {
  init: { type: "init", protocol: 2, viewId: "v", seq: 0, state, tx: { threadId: "t", rev: 0, entries: [], hasMore: false } },
  "state.patch": { type: "state.patch", seq: 1, slice: "queue", value: [] },
  "tx.ops": { type: "tx.ops", threadId: "t", rev: 1, ops },
  "tx.reset": { type: "tx.reset", threadId: "t", rev: 2, entries: [], hasMore: true },
  "tx.page": { type: "tx.page", threadId: "t", entries: [], hasMore: false },
  "term.append": { type: "term.append", terminalId: "x", offset: 0, text: "ok\n" },
  "term.state": { type: "term.state", terminalId: "x", exit: { code: 0 } },
  result: { type: "result", requestId: "r", ok: true },
  notice: { type: "notice", level: "error", text: "Agent crashed", action: { label: "Restart", command: "shipwreck.openChat" } },
  ui: { type: "ui", action: "focusComposer" },
  attach: { type: "attach", attachments: [{ uri: "file:///a.ts", name: "a.ts", kind: "file" }] },
  fileContext: { type: "fileContext", uri: "file:///a.ts", context: { diagnostics: { error: 0, warning: 0, items: [] } } },
  mentions: { type: "mentions", results: [] },
};

describe("contracts v1", () => {
  it("routes every domain event variant", () => {
    for (const [t, e] of Object.entries(events)) {
      expect(e.t).toBe(t);
      expect(routeEvent(e)).toBeTypeOf("string");
    }
  });

  it("keys every entry kind as `${kind}:${id}`", () => {
    for (const [kind, e] of Object.entries(entries)) {
      expect(e.kind).toBe(kind);
      expect(e.key).toBe(`${kind}:${entryId(e)}`);
    }
  });

  it("addresses every transcript op by key", () => {
    expect(ops.map(applies)).toEqual([
      "agent_message:a",
      "agent_message:a",
      "agent_message:a",
      "tool_call:c",
      "tool_call:c",
      "marker:m",
    ]);
  });

  it("covers every view message and host message type", () => {
    for (const [type, m] of Object.entries(viewMsgs)) expect(m.type).toBe(type);
    for (const [type, m] of Object.entries(hostMsgs)) expect(m.type).toBe(type);
  });

  it("types state patches by slice", () => {
    expectTypeOf<SliceName>().toEqualTypeOf<keyof HostState>();
    // @ts-expect-error the queue slice carries QueueItem[], not a connection
    const wrong: HostMsg = { type: "state.patch", seq: 1, slice: "queue", value: state.connection };
    expect(wrong.type).toBe("state.patch");
  });

  it("keeps the v2 lifecycle vocabulary", () => {
    expectTypeOf<SessionState>().toEqualTypeOf<"idle" | "running" | "requires_action" | "unknown">();
    expectTypeOf<ToolStatus>().toEqualTypeOf<"pending" | "in_progress" | "completed" | "failed" | "cancelled" | "paused">();
    expectTypeOf<BackgroundItem["type"]>().toEqualTypeOf<"terminal" | "tool_call" | "subagent">();
    // Patch: omitted = unchanged, null = clear.
    expectTypeOf<{ title: null }>().toMatchTypeOf<Patch<ToolCallFields>>();
    expectTypeOf<Record<string, never>>().toMatchTypeOf<Patch<ToolCallFields>>();
  });

  it("stays compatible with the legacy shapes it replaces", () => {
    expectTypeOf<InstallerLaunchSpec>().toMatchTypeOf<LaunchSpec>();
    expectTypeOf<AgentDescriptor["iconUri"]>().toEqualTypeOf<string | undefined>();
    // Legacy messages stay valid in both directions until Phase C.
    expectTypeOf<WebviewMessage>().toMatchTypeOf<ViewMsg>();
    expectTypeOf<HostMessage>().toMatchTypeOf<AnyHostMsg>();
    // v2 prompt means "inserted": it resolves with a messageId, not a stop reason.
    expectTypeOf<Awaited<ReturnType<AgentClient["prompt"]>>>().toEqualTypeOf<{ messageId: string }>();
    expectTypeOf<Parameters<AgentLauncher["launch"]>[0]>().toEqualTypeOf<LaunchSpec>();
  });

  it("ships no runtime code in src/protocol", () => {
    const dir = join(__dirname, "../../src/protocol");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
      const out = transformSync(readFileSync(join(dir, f), "utf8"), { loader: "ts", format: "esm" }).code;
      expect(out.trim(), f).toBe("");
    }
  });

  it("provides a fake clock that satisfies the Clock port", () => {
    const clock: Clock = new FakeClock();
    const fired: number[] = [];
    clock.setTimeout(() => fired.push(clock.now()), 50);
    clock.setTimeout(() => fired.push(-1), 10).dispose();
    (clock as FakeClock).advance(100);
    expect(fired).toEqual([50]);
    expect(clock.now()).toBe(100);
  });
});
