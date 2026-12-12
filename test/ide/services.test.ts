import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdeServices } from "../../src/ide/services";
import type { AgentCaps } from "../../src/protocol";
import { fake, resetFake } from "../vscode-fake";

vi.mock("vscode", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  comments: { createCommentController: () => ({ createCommentThread: () => ({}), dispose: () => undefined }) },
}));

const caps = (o: Partial<AgentCaps>): AgentCaps => ({
  image: false, audio: false, embeddedContext: false, mcpStdio: false, mcpHttp: false, additionalDirectories: false,
  delete: false, title: false, authStatus: false, list: false, resume: false, ...o,
});

let services: IdeServices;
beforeEach(() => {
  resetFake();
  services = new IdeServices({ extensionPath: path.resolve("ext"), version: "0.2.0" });
});
afterEach(() => services.dispose());

describe("IDE MCP server per session", () => {
  it("gives HTTP-capable agents the shared HTTP server, so no bridge process starts", async () => {
    await services.ready();
    const specs = services.mcpServersFor(caps({ mcpHttp: true, mcpStdio: true }), "sess-1");
    expect(specs).toHaveLength(1);
    const spec = specs[0];
    if (spec.type !== "http") throw new Error(`expected http, got ${spec.type}`);
    expect(spec.name).toBe("vscode");
    expect(spec.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/sess-1$/);

    const res = await fetch(spec.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...Object.fromEntries(spec.headers.map((h) => [h.name, h.value])) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["read_file", "apply_edit", "rename_symbol", "code_actions", "apply_code_action", "run_task", "search_text", "format_document", "get_diagnostics"]));
  });

  it("falls back to the stdio bridge with an absolute command, and follows the settings", async () => {
    const [stdio] = services.mcpServersFor(caps({ mcpStdio: true }), "s");
    if (stdio?.type !== "stdio") throw new Error("expected stdio");
    expect(path.isAbsolute(stdio.command)).toBe(true);
    expect(stdio.args).toEqual([path.resolve("ext", "dist", "ideBridge.js")]);

    await services.ready();
    fake.config["ide.mcpTransport"] = "stdio";
    expect(services.mcpServersFor(caps({ mcpHttp: true, mcpStdio: true }), "s").map((s) => s.type)).toEqual(["stdio"]);
    fake.config["ide.mcpTransport"] = "http";
    expect(services.mcpServersFor(caps({ mcpStdio: true }), "s")).toEqual([]);
    fake.config.ideTools = false;
    expect(services.mcpServersFor(caps({ mcpHttp: true, mcpStdio: true }), "s")).toEqual([]);
  });
});
