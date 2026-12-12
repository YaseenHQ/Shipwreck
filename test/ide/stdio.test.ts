import * as net from "node:net";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { McpDispatcher, type McpTool } from "../../src/ide/protocol";
import { LineSplitter, McpStdioServer } from "../../src/ide/server/stdio";

describe("LineSplitter", () => {
  it("yields the same lines however the stream is chunked", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ unit: fc.constantFrom("a", "é", "\r", "\n", "{", " ") , maxLength: 40 }), { maxLength: 12 }),
        fc.array(fc.nat(), { maxLength: 12 }),
        (parts, cuts) => {
          const text = parts.join("\n") + "\n";
          const splitter = new LineSplitter(() => Infinity);
          const got: string[] = [];
          let at = 0;
          for (const c of [...cuts.map((n) => n % (text.length + 1)).sort((a, b) => a - b), text.length]) {
            const lines = splitter.push(text.slice(at, c));
            if (lines === "overflow") throw new Error("overflow");
            got.push(...lines);
            at = c;
          }
          const want = text.split("\n").slice(0, -1).map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
          expect(got).toEqual(want);
        },
      ),
    );
  });

  it("reports overflow once an unterminated line passes the limit", () => {
    const splitter = new LineSplitter(() => 8);
    expect(splitter.push("12345")).toEqual([]);
    expect(splitter.push("6789")).toBe("overflow");
  });
});

const whoami: McpTool = { name: "whoami", description: "", inputSchema: { type: "object" }, run: async (_a, ctx) => ctx.session };
const servers: McpStdioServer[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.dispose()));

describe("stdio bridge socket", () => {
  it("serves the session the bridge names after the token, and drops a wrong token", async () => {
    const server = new McpStdioServer(new McpDispatcher(() => [whoami], { name: "t", version: "0", instructions: "" }), { bridgePath: "/abs/ideBridge.js" });
    servers.push(server);
    const spec = server.spec("thread 1");
    if (spec.type !== "stdio") throw new Error("expected stdio");
    const env = Object.fromEntries(spec.env.map((e) => [e.name, e.value]));
    expect(spec.command).toBe(process.execPath);
    await server.start();

    const answer = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(env.ACP_IDE_PIPE, () => {
        sock.write(`${env.ACP_IDE_TOKEN} ${env.ACP_IDE_SESSION}\n`);
        sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami" } }) + "\n");
      });
      sock.setEncoding("utf8").on("data", (d: string) => (resolve(d), sock.destroy()));
      sock.on("error", reject);
    });
    expect(JSON.parse(answer).result.content[0].text).toBe("thread 1");

    const closed = await new Promise<boolean>((resolve) => {
      const sock = net.connect(env.ACP_IDE_PIPE, () => sock.write("nope\n"));
      sock.on("close", () => resolve(true));
      sock.on("error", () => resolve(true));
    });
    expect(closed).toBe(true);
  });
});
