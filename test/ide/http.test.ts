import * as http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { McpDispatcher, type McpTool } from "../../src/ide/protocol";
import { McpHttpServer } from "../../src/ide/server/http";

const whoami: McpTool = {
  name: "whoami",
  description: "session key",
  inputSchema: { type: "object" },
  run: async (_args, ctx) => ctx.session,
};

const servers: McpHttpServer[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.dispose()));

async function start(o: { port?: number } = {}) {
  const server = new McpHttpServer(new McpDispatcher(() => [whoami], { name: "t", version: "0", instructions: "" }), o);
  servers.push(server);
  await server.start();
  return server;
}

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } };

describe("IDE MCP over HTTP", () => {
  it("answers a tool call for the session in the URL when the bearer token is given", async () => {
    const server = await start();
    const spec = server.spec("thread/1 a");
    if (spec?.type !== "http") throw new Error("expected an http spec");
    expect(spec.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
    const auth = Object.fromEntries(spec.headers.map((h) => [h.name, h.value]));

    const res = await post(spec.url, call, auth);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "thread/1 a" }], isError: false } });

    const note = await post(spec.url, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
    expect(note.status).toBe(202);
  });

  it("refuses requests without the token, from browser origins, and other methods", async () => {
    const server = await start();
    const spec = server.spec("s");
    if (spec?.type !== "http") throw new Error("expected an http spec");
    const auth = { Authorization: `Bearer ${server.token}` };

    expect((await post(spec.url, call)).status).toBe(401);
    expect((await post(spec.url, call, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(spec.url, call, { ...auth, Origin: "https://example.com" })).status).toBe(403);
    expect((await fetch(spec.url, { headers: auth })).status).toBe(405);
    expect((await post(spec.url, call, { ...auth, "MCP-Protocol-Version": "1999-01-01" })).status).toBe(400);
  });

  it("rebinds on another port when listen fails", async () => {
    const taken = http.createServer();
    await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
    const port = (taken.address() as import("node:net").AddressInfo).port;
    try {
      const server = await start({ port });
      expect(server.port).toBeGreaterThan(0);
      expect(server.port).not.toBe(port);
    } finally {
      taken.close();
    }
  });
});
