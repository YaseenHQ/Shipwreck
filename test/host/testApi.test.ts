/*
 * The hook the real-VS-Code suite (test/e2e) drives: present only when the
 * extension runs under the test runner, and it acts exactly like a chat view.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionMode } from "../vscode-fake";
import { fakeAgents } from "./fakes/fakeAgent";
import { startHost, type ExtensionHost } from "./fakes/extensionHost";

vi.mock("child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("child_process")>();
  const { fakeAgents } = await import("./fakes/fakeAgent.js");
  return { ...real, spawn: (cmd: string, args: string[]) => fakeAgents.current.spawn(cmd, args) };
});

let host: ExtensionHost | undefined;
afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("test API", () => {
  it("is not exposed outside the test runner", async () => {
    host = await startHost({ agents: ["A"] });
    expect(host.exports.testApi).toBeUndefined();
    await host.dispose();
    host = await startHost({ agents: ["A"], extensionMode: ExtensionMode.Production });
    expect(host.exports.testApi).toBeUndefined();
  });

  it("under the test runner it drives a view's chat and reads back the transcript, threads and badge", async () => {
    host = await startHost({ agents: ["A"], extensionMode: ExtensionMode.Test, config: { defaultAgent: "A" } });
    const api = host.exports.testApi!;
    const view = host.openView();
    view.hello();
    expect(api.views()).toEqual([expect.objectContaining({ viewId: view.viewId, kind: "sidebar" })]);
    expect(api.badge()).toBe(0);

    await api.send(view.viewId, { type: "sendPrompt", text: "hello there", attachments: [], requestId: "r1" });
    const threadId = await vi.waitFor(() => api.views()[0].threadId!, { timeout: 3000 });
    await vi.waitFor(() => expect(api.state(threadId).session?.state).toBe("idle"), { timeout: 3000 });
    expect(api.entries(threadId).filter((e) => e.kind === "user_message")).toHaveLength(1);
    expect(api.state(threadId).threads.list.map((t) => t.title)).toEqual(["hello there"]);
    // What the API reports is what the view was shown.
    expect(view.screen.threads.map((t) => t.title)).toEqual(["hello there"]);

    // A pending permission makes the chat wait for the user: the view's badge counts it.
    fakeAgents.current.get("A").on("session/prompt", async (p, agent) => {
      await agent.ask("session/request_permission", {
        sessionId: p.sessionId,
        toolCall: { toolCallId: "t1", title: "Run npm test", kind: "execute", status: "pending" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      });
      return { stopReason: "end_turn" };
    });
    await api.send(view.viewId, { type: "sendPrompt", text: "run the tests", attachments: [], requestId: "r2" });
    await vi.waitFor(() => expect(api.badge()).toBe(1), { timeout: 3000 });
    const card = api.entries(threadId).find((e) => e.kind === "permission" && !e.outcome)!;
    await api.send(view.viewId, { type: "permissionResponse", entryId: card.key, optionId: "yes" });
    await vi.waitFor(() => expect(api.badge()).toBe(0), { timeout: 3000 });
  });
});
