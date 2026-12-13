/**
 * Permission requests whose subject is not a real tool call. A real agent
 * (Echadron) rides `session/request_permission` for plan approvals
 * (`switch_mode`) and multiple-choice questions (`think`) under tool call ids
 * it never reports in a `session/update`. The scripted agent below sends the
 * exact frames that agent sends, over v2 and over v1.
 */
import type * as acp from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import type { ClientHandlers, DomainEvent, PermissionAsk } from "../../src/protocol";
import { memoryPair } from "../helpers/memoryPair";
import { allowAll, fakeLaunch, record } from "../fakes/launchFake";

type Msg = { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

const QUESTION = {
  toolCallId: "question-q1",
  title: "Which database?",
  kind: "think",
  status: "pending",
  rawInput: { question: "Which database?", options: ["Postgres", "SQLite"] },
};
const QUESTION_OPTIONS = [
  { optionId: "choice-0", name: "Postgres", kind: "allow_once" },
  { optionId: "choice-1", name: "SQLite", kind: "allow_once" },
  { optionId: "decline", name: "Skip", kind: "reject_once" },
];
const APPROVAL_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Always", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

/** A scripted agent speaking `version` only; `go` runs the turn below. */
function scripted(version: 1 | 2): () => acp.Stream {
  return () => {
    const [client, agent] = memoryPair();
    const out = agent.writable.getWriter();
    const send = (m: Msg) => void out.write(m as acp.AnyMessage);
    const waiting = new Map<string, (r: unknown) => void>();
    let n = 0;
    const ask = (method: string, params: Record<string, unknown>) =>
      new Promise<unknown>((resolve) => {
        const id = `agent-${++n}`;
        waiting.set(id, resolve);
        send({ jsonrpc: "2.0", id, method, params });
      });
    const update = (sessionId: string, u: Record<string, unknown>) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
    const permission = (sessionId: string, toolCall: Record<string, unknown> & { title: string }, description: string, options: unknown[]) =>
      ask(
        "session/request_permission",
        version === 2
          ? { sessionId, title: toolCall.title, description, subject: { type: "tool_call", toolCall }, options }
          : { sessionId, toolCall, options },
      );

    const turn = async (sessionId: string) => {
      // ask_user: the tool call is reported; the question rides a permission under its own id.
      const call = { toolCallId: "c1", title: "ask_user", kind: "other", status: "in_progress", rawInput: { question: "Which database?" } };
      update(sessionId, version === 2 ? { sessionUpdate: "tool_call_update", ...call } : { sessionUpdate: "tool_call", ...call });
      await permission(sessionId, QUESTION, "Which database?", QUESTION_OPTIONS);
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "SQLite" } }] });
      // A reported tool call asking for approval.
      const bash = { toolCallId: "c2", title: "bash ls", kind: "execute", status: "in_progress", rawInput: { command: "ls" } };
      update(sessionId, version === 2 ? { sessionUpdate: "tool_call_update", ...bash } : { sessionUpdate: "tool_call", ...bash });
      await permission(sessionId, { ...bash, status: "pending" }, "", APPROVAL_OPTIONS);
      // An unreported call naming a file, refused.
      const edit = { toolCallId: "c3", title: "write_file a.txt", kind: "edit", status: "pending", locations: [{ path: "/w/a.txt" }] };
      await permission(sessionId, edit, "", APPROVAL_OPTIONS);
      // exit_plan without a call id.
      const plan = { toolCallId: "plan-p1", title: "Ready to code?", kind: "switch_mode", status: "pending", rawInput: { plan: "1. Do it" } };
      await permission(sessionId, plan, "1. Do it", [
        { optionId: "accept", name: "Yes, start implementing", kind: "allow_once" },
        { optionId: "keep", name: "No, keep planning", kind: "reject_once" },
      ]);
      update(sessionId, { sessionUpdate: "agent_message_chunk", ...(version === 2 ? { messageId: "turn1:agent_message" } : {}), content: { type: "text", text: "done" } });
    };

    void (async () => {
      const reader = agent.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        const m = value as Msg;
        if (m.method === undefined && m.id !== undefined) {
          waiting.get(String(m.id))?.(m.result);
          waiting.delete(String(m.id));
          continue;
        }
        const p = m.params ?? {};
        switch (m.method) {
          case "initialize":
            if (p.protocolVersion !== version) {
              send({ jsonrpc: "2.0", id: m.id, error: { code: -32022, message: "Unsupported protocol version", data: { requested: p.protocolVersion, supported: [version] } } });
            } else if (version === 2) {
              send({
                jsonrpc: "2.0",
                id: m.id,
                result: {
                  protocolVersion: 2,
                  info: { name: "echadron", version: "1.0.0" },
                  authMethods: [],
                  capabilities: { session: { prompt: { image: {}, audio: {}, embeddedContext: {} }, mcp: { stdio: {}, http: {} }, additionalDirectories: {} } },
                },
              });
            } else {
              send({
                jsonrpc: "2.0",
                id: m.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "echadron", version: "1.0.0" },
                  authMethods: [],
                  agentCapabilities: { loadSession: false, promptCapabilities: { image: true, audio: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: false } },
                },
              });
            }
            break;
          case "session/new":
            send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1", configOptions: [] } });
            break;
          case "session/prompt": {
            const sessionId = String(p.sessionId);
            // The turn runs beside the reader: it waits on the client's permission answers.
            if (version === 2) {
              send({ jsonrpc: "2.0", id: m.id, result: { messageId: "turn1:user" } });
              update(sessionId, { sessionUpdate: "state_update", state: "running" });
              void turn(sessionId).then(() => update(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }));
            } else {
              void turn(sessionId).then(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }));
            }
            break;
          }
          default:
            if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
        }
      }
    })();
    return client;
  };
}

/** Answers the question with SQLite, allows the reported call, refuses the rest. */
const answers: ClientHandlers = {
  ...allowAll,
  requestPermission: (req: PermissionAsk) => {
    const pick = req.options.find((o) => o.optionId === "choice-1" || o.optionId === "allow_once") ?? req.options[0];
    const refuse = req.subject?.type === "tool_call" && (req.subject.toolCallId === "c3" || req.subject.toolCallId.startsWith("plan-"));
    const reject = req.options.find((o) => o.kind.startsWith("reject"));
    return Promise.resolve({ outcome: "selected", optionId: refuse && reject ? reject.optionId : pick.optionId });
  },
};

const toolEvents = (events: DomainEvent[], id: string) =>
  events.filter((e): e is Extract<DomainEvent, { t: "tool.upsert" }> => e.t === "tool.upsert" && e.toolCallId === id);

describe.each([2, 1] as const)("permission subjects from a real agent over ACP v%s", (version) => {
  it("makes no tool card for a question or plan id the agent never reports, and closes a refused unreported call", async () => {
    const asks: PermissionAsk[] = [];
    const f = fakeLaunch({ transport: scripted(version) });
    const client = await f.launch({ ...answers, requestPermission: (r, s) => (asks.push(r), answers.requestPermission(r, s)) });
    expect(client.protocol).toBe(version);
    const rec = record(client);
    const { sessionId } = await client.newSession({ cwd: "/w", mcpServers: [] });
    await client.prompt(sessionId, [{ type: "text", text: "go" }], { idempotencyKey: "k" });
    await rec.until((e) => e.t === "message.chunk" && e.block.type === "text" && e.block.text === "done");

    // The question and the plan show as their permission cards only.
    expect(toolEvents(rec.events, "question-q1")).toEqual([]);
    expect(toolEvents(rec.events, "plan-p1")).toEqual([]);
    expect(asks.find((a) => a.subject?.type === "tool_call" && a.subject.toolCallId === "question-q1")).toMatchObject({
      title: "Which database?",
      subject: { patch: { kind: "think" } },
      options: QUESTION_OPTIONS,
    });
    // The reported calls are patched by their subjects as before.
    expect(toolEvents(rec.events, "c2").map((e) => e.patch.status)).toEqual(["in_progress", "pending"]);
    expect(toolEvents(rec.events, "c1").at(-1)?.patch.status).toBe("completed");
    // An unreported call naming a file still shows (edit tracking needs its path), and is closed once refused.
    expect(toolEvents(rec.events, "c3").map((e) => e.patch.status)).toEqual(["pending", "cancelled"]);
    expect(toolEvents(rec.events, "c3")[0].patch.locations).toEqual([{ path: "/w/a.txt" }]);
    await client.shutdown({ graceMs: 10 });
  });
});
