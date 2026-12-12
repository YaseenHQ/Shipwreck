import { describe, expect, it } from "vitest";
import { DEFAULT_TOOL_BUDGET_MS, McpDispatcher, type McpTool, VERSION_META_KEY } from "../../src/ide/protocol";
import { FakeClock } from "../helpers/fakeClock";

const info = { name: "test-ide", version: "1.2.3", instructions: "test tools" };
const peer = { id: "p1", session: "s1" };
const req = (id: number, method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id, method, params });
const flush = () => new Promise((r) => setImmediate(r));

function dispatcher(tools: McpTool[], clock = new FakeClock()) {
  return { d: new McpDispatcher(() => tools, info, clock), clock };
}

const echo: McpTool = {
  name: "echo",
  description: "echo",
  inputSchema: { type: "object" },
  run: async (args, ctx) => `${ctx.session}:${String(args.text)}`,
};

describe("MCP revisions", () => {
  it("serves 2026-07-28 clients through server/discover and per-request _meta, without initialize", async () => {
    const { d } = dispatcher([echo]);
    const disc = (await d.handle(req(1, "server/discover"), peer)) as { result: Record<string, unknown> };
    expect(disc.result).toMatchObject({
      supportedVersions: expect.arrayContaining(["2026-07-28", "2025-11-25", "2024-11-05"]),
      capabilities: { tools: {} },
      serverInfo: { name: "test-ide", version: "1.2.3" },
    });

    const meta = { _meta: { [VERSION_META_KEY]: "2026-07-28" } };
    const call = (await d.handle(req(2, "tools/call", { name: "echo", arguments: { text: "hi" }, ...meta }), peer)) as {
      result: { content: { text: string }[]; isError: boolean };
    };
    expect(call.result).toEqual({ content: [{ type: "text", text: "s1:hi" }], isError: false });

    const bad = (await d.handle(req(3, "tools/list", { _meta: { [VERSION_META_KEY]: "1999-01-01" } }), peer)) as {
      error: { code: number; data: { supported: string[] } };
    };
    expect(bad.error.code).toBe(-32602);
    expect(bad.error.data.supported).toContain("2026-07-28");
  });

  it("negotiates older clients through initialize", async () => {
    const { d } = dispatcher([echo]);
    const init = async (v: string) =>
      ((await d.handle(req(1, "initialize", { protocolVersion: v, capabilities: {} }), peer)) as { result: { protocolVersion: string } })
        .result.protocolVersion;
    expect(await init("2025-06-18")).toBe("2025-06-18");
    expect(await init("2024-11-05")).toBe("2024-11-05");
    expect(await init("1999-01-01")).toBe("2025-11-25");
    expect(await d.handle({ jsonrpc: "2.0", method: "notifications/initialized" }, peer)).toBeUndefined();
    const unknown = (await d.handle(req(2, "resources/list"), peer)) as { error: { code: number } };
    expect(unknown.error.code).toBe(-32601);
  });
});

describe("tool budget and cancellation", () => {
  it("answers a call to a hung provider with an error after 10 s", async () => {
    const hung: McpTool = { ...echo, name: "find_references", run: () => new Promise<string>(() => undefined) };
    const { d, clock } = dispatcher([hung]);
    let answer: unknown;
    void d.handle(req(7, "tools/call", { name: "find_references", arguments: {} }), peer).then((a) => (answer = a));
    clock.advance(DEFAULT_TOOL_BUDGET_MS - 1);
    await flush();
    expect(answer).toBeUndefined();
    clock.advance(1);
    await flush();
    expect(answer).toMatchObject({ id: 7, result: { isError: true, content: [{ text: expect.stringMatching(/within 10 s/) }] } });
    expect(clock.pending()).toBe(0);
  });

  it("aborts a call on notifications/cancelled and sends no response", async () => {
    let signal: AbortSignal | undefined;
    const slow: McpTool = { ...echo, run: (_a, ctx) => ((signal = ctx.signal), new Promise<string>(() => undefined)) };
    const { d } = dispatcher([slow]);
    const pending = d.handle(req(9, "tools/call", { name: "echo", arguments: {} }), peer);
    await flush();
    // The same id from another peer cancels nothing.
    await d.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } }, { ...peer, id: "other" });
    expect(signal?.aborted).toBe(false);
    await d.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } }, peer);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toBeUndefined();
  });
});
