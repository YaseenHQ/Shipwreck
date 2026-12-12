import { describe, expect, it } from "vitest";
import { toTraceEvents, Tracer } from "../../src/acp/trace";
import { fakeLaunch } from "../fakes/launchFake";

describe("ACP trace (O5)", () => {
  it("records nothing when off, no bodies at messages, and redacted bodies at verbose", () => {
    const t = new Tracer(10, () => 1000);
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: {
        sessionId: "s1",
        cwd: "/w",
        mcpServers: [
          { type: "stdio", name: "a", command: "/bin/a", args: [], env: [{ name: "TOKEN", value: "sekrit" }] },
          { type: "http", name: "b", url: "https://user:pw@mcp.example/x?api_key=k&page=2", headers: [{ name: "Authorization", value: "Bearer t" }] },
        ],
      },
    };
    t.record("out", req);
    expect(t.frames()).toEqual([]);

    t.setLevel("messages");
    t.record("out", req);
    expect(t.frames()[0]).toEqual({ ts: 1000, dir: "out", kind: "request", method: "session/new", id: 1, session: "s1", protocol: "acp" });

    t.setLevel("verbose");
    t.record("out", req);
    t.record("in", { jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } });
    const [, sent, answer] = t.frames();
    const text = JSON.stringify(sent.body);
    expect(text).not.toMatch(/sekrit|Bearer t|user:pw|api_key=k/);
    expect(text).toContain("page=2");
    expect(answer).toMatchObject({ kind: "response", method: "session/new", body: { sessionId: "s1" } });
  });

  it("exports trace-viewer events from a real exchange, oldest first, bounded by the ring", async () => {
    const f = fakeLaunch();
    const client = await f.launch();
    const frames: unknown[] = [];
    client.onTrace((fr) => frames.push(fr));
    client.setTrace("verbose");
    await client.newSession({ cwd: "/w", mcpServers: [] });
    const lines = toTraceEvents(frames as never, { client: "shipwreck", agent: "fake" }).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: "request", method: "session/new", from: "shipwreck", to: "fake", ts: 0 });
    expect(lines[1]).toMatchObject({ type: "response", from: "fake", to: "shipwreck", is_error: false });

    const ring = new Tracer(3);
    ring.setLevel("messages");
    for (let i = 0; i < 5; i++) ring.record("out", { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: `s${i}` } });
    expect(ring.frames().map((x) => x.session)).toEqual(["s2", "s3", "s4"]);
  });
});
